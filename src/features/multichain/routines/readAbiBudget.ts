const MAX_READ_ABI_BYTES = 32 * 1024
export const MAX_READ_ABI_FRAGMENTS = 128
const MAX_ABI_STRUCTURE = 512

export class ReadAbiBudgetError extends Error {
    constructor(reason: string) {
        super(`XM transaction ABI budget exhausted: ${reason}`)
    }
}

export class ReadAbiBudget {
    bytes = MAX_READ_ABI_BYTES
    fragments = MAX_READ_ABI_FRAGMENTS
    structure = MAX_ABI_STRUCTURE

    exhaust(reason: string): never {
        this.bytes = 0
        this.fragments = 0
        this.structure = 0
        throw new ReadAbiBudgetError(reason)
    }

    chargeStructure(cost: number): void {
        if (cost > this.structure) {
            this.exhaust("ABI method is too complex")
        }
        this.structure -= cost
    }

    chargeBytes(text: string): string {
        const size = Buffer.byteLength(text)
        if (size > this.bytes) {
            this.exhaust(`ABI exceeds ${MAX_READ_ABI_BYTES} bytes per transaction`)
        }
        this.bytes -= size
        return text
    }
}
