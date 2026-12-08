/**
 * Canonical JSON for arbitrary stored data (storage program records, their
 * payloads): one spelling per JSON value, so a state root computed over it is
 * the same on every node.
 *
 * It is deliberately not `jcsCanonicalize`. JCS refuses non-integer numbers
 * and NFC-normalizes string values; stored data may carry floats, and
 * normalizing would make two different stored strings hash the same while
 * the node still serves different bytes for them.
 *
 * Rules:
 * - Object keys sort by UTF-16 code units (the default `Array.prototype.sort`
 *   order) on their spelling as stored. Arrays keep their order.
 * - Strings, numbers and booleans are spelled by `JSON.stringify`: ECMAScript
 *   number-to-string for finite numbers (so `-0` is `0`, `1e21` is `1e+21`),
 *   and lone surrogates escaped as `\udXXX`. No Unicode normalization.
 * - The value model is JSON's: `toJSON` is honoured (a `Date` becomes its ISO
 *   string), object members whose value is undefined, a function or a symbol
 *   are omitted, and such array elements become `null`. So the canonical form
 *   of a value equals that of its `JSON.parse(JSON.stringify(...))` round trip,
 *   which is what a row read back from the database is.
 *
 * It throws where JSON would lose data silently or where there is no JSON
 * spelling: undefined (or a function or symbol) at the top level, non-finite
 * numbers (`JSON.stringify` turns them into `null`), bigint (no JSON number
 * represents it exactly; callers store it as a decimal string), a `Map`,
 * `Set` or binary buffer (serialized as `{}` by `JSON.stringify`), and cycles.
 * Shared, non-cyclic references are fine.
 */
/**
 * Orders strings by UTF-16 code units, the order of a comparator-less
 * `Array.prototype.sort`. Never `localeCompare`: a locale-dependent order
 * would give nodes in different locales different bytes.
 */
export function compareCodeUnits(a: string, b: string): number {
    if (a < b) return -1
    if (a > b) return 1
    return 0
}

export function canonicalJson(value: unknown): string {
    const out = serialize(value)
    if (out === undefined) {
        throw new Error(`canonicalJson: top-level value has no JSON form: ${typeof value}`)
    }
    return out
}

/** An array or object being spelled: the members left to visit. */
type Frame =
    | { obj: object; array: unknown[]; next: number }
    | { obj: object; record: Record<string, unknown>; keys: string[]; next: number; written: number }

/** A value's spelling, or the container to descend into. */
type Step = { out: string | undefined } | { frame: Frame }

/**
 * Iterative, so the depth of a value never reaches the call stack, and every
 * token goes to one output list, so the cost is linear in the output whatever
 * the depth. Visits members in the order a recursive walk would, so `toJSON`
 * runs in the same order and the output is the same.
 */
function serialize(root: unknown): string | undefined {
    const ancestors = new Set<object>()
    const first = step(root, "", ancestors)
    if ("out" in first) return first.out
    const out: string[] = []
    const stack: Frame[] = [first.frame]
    out.push("array" in first.frame ? "[" : "{")
    while (stack.length > 0) {
        const frame = stack[stack.length - 1]
        let child: Step | undefined
        if ("array" in frame) {
            if (frame.next < frame.array.length) {
                const i = frame.next++
                if (i > 0) out.push(",")
                child = step(frame.array[i], String(i), ancestors)
                // Holes and members with no JSON form are spelled null
                if ("out" in child) out.push(child.out ?? "null")
            }
        } else if (frame.next < frame.keys.length) {
            const k = frame.keys[frame.next++]
            child = step(frame.record[k], k, ancestors)
            const spelled = "frame" in child || child.out !== undefined
            if (spelled) {
                if (frame.written++ > 0) out.push(",")
                out.push(JSON.stringify(k), ":")
                if ("out" in child) out.push(child.out as string)
            }
        }
        if (child === undefined) {
            out.push("array" in frame ? "]" : "}")
            stack.pop()
            ancestors.delete(frame.obj)
        } else if ("frame" in child) {
            out.push("array" in child.frame ? "[" : "{")
            stack.push(child.frame)
        }
    }
    return out.join("")
}

function step(raw: unknown, key: string, ancestors: Set<object>): Step {
    let value = raw
    if (
        value !== null &&
        (typeof value === "object" || typeof value === "bigint") &&
        typeof (value as { toJSON?: unknown }).toJSON === "function"
    ) {
        value = (value as { toJSON: (k: string) => unknown }).toJSON(key)
    }
    if (value instanceof Number || value instanceof String || value instanceof Boolean) {
        value = value.valueOf()
    }

    if (value === null) return { out: "null" }
    switch (typeof value) {
        case "string":
        case "boolean":
            return { out: JSON.stringify(value) }
        case "number":
            if (!Number.isFinite(value)) {
                throw new TypeError(`canonicalJson: non-finite number: ${value}`)
            }
            return { out: JSON.stringify(value) }
        case "bigint":
            throw new TypeError("canonicalJson: bigint has no JSON form; store it as a decimal string")
        case "undefined":
        case "function":
        case "symbol":
            return { out: undefined }
    }

    const obj = value as object
    if (obj instanceof Map || obj instanceof Set || ArrayBuffer.isView(obj) || obj instanceof ArrayBuffer) {
        throw new TypeError(`canonicalJson: ${obj.constructor.name} has no faithful JSON form`)
    }
    if (ancestors.has(obj)) throw new Error("canonicalJson: circular reference")
    ancestors.add(obj)
    if (Array.isArray(obj)) {
        return { frame: { obj, array: obj, next: 0 } }
    }
    const record = obj as Record<string, unknown>
    return {
        frame: { obj, record, keys: Object.keys(record).sort(compareCodeUnits), next: 0, written: 0 },
    }
}
