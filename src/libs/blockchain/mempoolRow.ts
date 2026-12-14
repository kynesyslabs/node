import { TRANSACTION_STATUS } from "src/utilities/constants"
import { int8Value } from "./validation/postgresStorable"

/**
 * What the merge inserts for `tx` (Mempool.receive): the tx as the peer sent
 * it, pending, with the signed timestamp and nonce in the row's own columns,
 * as addTransaction stores them. The peer's own two are unsigned.
 */
export function mergeRowValues<T>(tx: T) {
    const content = (tx as { content?: { timestamp?: unknown; nonce?: unknown } } | null)
        ?.content
    return {
        ...tx,
        status: TRANSACTION_STATUS.PENDING,
        // Unsigned: nothing reads it, and stored as sent it was free padding
        extra: null,
        timestamp: content?.timestamp,
        nonce: content?.nonce,
    }
}

/**
 * A `text` or `varchar` column as it reads back: the string the driver sends
 * for the value (a number or boolean as its toString(), an object as its
 * JSON text, an array as an array literal). Null and undefined are NULL.
 */
function textRead(value: unknown): unknown {
    if (value === null || value === undefined) return null
    if (Array.isArray(value)) {
        const items = value.map(item => {
            if (item === null || item === undefined) return "NULL"
            if (Array.isArray(item)) return textRead(item)
            return `"${String(textRead(item)).replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`
        })
        return `{${items.join(",")}}`
    }
    return typeof value === "object" ? JSON.stringify(value) : String(value)
}

/**
 * A `bigint` column as it reads back: the decimal text of the int8 Postgres
 * read from what the driver sent. A value it reads none from fails the
 * insert, and is left as it is.
 */
function int8Read(value: unknown): unknown {
    if (typeof value === "bigint") return value.toString()
    if (typeof value !== "number" && typeof value !== "string") return value
    return int8Value(String(value))?.toString() ?? value
}

/**
 * The `mempooltx` row as it reads back once the values `inserted` were, which
 * is the copy a merge request then carries: the columns of MempoolTx alone, in
 * its order, each as its column type returns it. A column left out takes its
 * default; the `json` and `jsonb` ones read back as they were written. Throws
 * on a value nested too deep to be written out.
 */
export function storedRow(inserted: object): Record<string, unknown> {
    const values = inserted as Record<string, unknown>
    return {
        hash: values.hash,
        timestamp: int8Read(values.timestamp),
        content: values.content,
        signature: values.signature,
        ed25519_signature: textRead(values.ed25519_signature),
        status: textRead(values.status),
        blockNumber: values.blockNumber,
        extra: values.extra ?? null,
        nonce: values.nonce === undefined ? "0" : int8Read(values.nonce),
        reference_block: values.reference_block,
    }
}
