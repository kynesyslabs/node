import { MAX_READ_DECODE_COST } from "./executors/abiDecodeCost"
import { gunzipSync } from "node:zlib"

const MAX_READ_ABI_BYTES = 32 * 1024
export const MAX_READ_ABI_FRAGMENTS = 128
const MAX_ABI_STRUCTURE = 512
export const MAX_READ_TX_REPLY_BYTES = 256 * 1024
export const XM_CONTRACT_READ_TIMEOUT_MS = 10_000

export class ReadAbiBudgetError extends Error {
    constructor(reason: string) {
        super(`XM transaction ABI budget exhausted: ${reason}`)
    }
}

export class ReadAbiBudget {
    argumentElements = 1024
    decodeCost = MAX_READ_DECODE_COST
    bytes = MAX_READ_ABI_BYTES
    fragments = MAX_READ_ABI_FRAGMENTS
    structure = MAX_ABI_STRUCTURE
    replyBytes = MAX_READ_TX_REPLY_BYTES

    exhaust(reason: string): never {
        this.argumentElements = 0
        this.decodeCost = 0
        this.bytes = 0
        this.fragments = 0
        this.structure = 0
        this.replyBytes = 0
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

    chargeReplyBytes(size: number): void {
        const cost = Number.isFinite(size) ? Math.max(0, Math.trunc(size)) : this.replyBytes + 1
        if (cost > this.replyBytes) this.exhaust(`Read replies exceed ${MAX_READ_TX_REPLY_BYTES} bytes per transaction`)
        this.replyBytes -= cost
    }

    deductReplyBytes(size: number): void {
        try { this.chargeReplyBytes(size) } catch { /* exhausted */ }
    }
}

export async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    void promise.catch(() => undefined)
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(Object.assign(new Error(message), { code: "TIMEOUT" })), ms)
            }),
        ])
    } finally {
        if (timer !== undefined) clearTimeout(timer)
    }
}

/** Axios options of every XM read request: redirects are not followed and the reply stays raw bytes. */
export const READ_HTTP_OPTIONS = { maxRedirects: 0, decompress: false, responseType: "arraybuffer" } as const

/** A read reply's plain bytes; its wire size, then any larger decoded size, is charged to `budget`. */
export function plainReplyBytes(
    raw: Uint8Array, headers: Record<string, unknown> | undefined, maxBytes: number, label: string, budget: ReadAbiBudget,
): Uint8Array {
    const tooLarge = (receivedBytes: number) =>
        Object.assign(new Error(`${label} reply exceeds ${maxBytes} bytes`), { code: "REPLY_TOO_LARGE", receivedBytes })
    budget.chargeReplyBytes(raw.byteLength)
    if (raw.byteLength > maxBytes) throw tooLarge(raw.byteLength)
    const enc = String(headers?.["content-encoding"] ?? "").trim().toLowerCase()
    if (enc === "" || enc === "identity") return raw
    if (enc === "gzip") {
        let out: Buffer
        try { out = gunzipSync(raw, { maxOutputLength: maxBytes }) } catch { throw tooLarge(maxBytes + 1) }
        budget.chargeReplyBytes(out.byteLength - raw.byteLength)
        return new Uint8Array(out.buffer, out.byteOffset, out.byteLength)
    }
    throw new Error(`Unsupported ${label} reply encoding: ${enc}`)
}
