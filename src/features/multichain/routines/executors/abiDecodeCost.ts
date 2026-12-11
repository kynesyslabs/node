import type { ParamType } from "ethers"

/** Largest EVM read reply, in bytes, the node decodes. */
export const MAX_READ_REPLY_BYTES = 64 * 1024

/**
 * Most bytes ethers may copy while decoding one read reply. ethers 6 copies
 * the whole reply on every word it reads (its inflation check builds its
 * error details eagerly) and the rest of a reader on every offset it follows,
 * so a reply's decode cost grows with its size squared, and with offsets that
 * point many elements at the same data, far beyond that. 64 MiB is about
 * 20 ms of decode on this thread; a 1,024-word reply takes half of it.
 */
export const MAX_READ_DECODE_COST = 64 * 1024 * 1024

const WORD = 32

interface Cursor {
    start: number
    length: number
    pos: number
}

class Refused extends Error {}

function isDynamic(type: ParamType, memo: Map<ParamType, boolean>): boolean {
    const known = memo.get(type)
    if (known !== undefined) return known
    let dynamic: boolean
    if (type.baseType === "string" || type.baseType === "bytes") dynamic = true
    else if (type.isArray()) dynamic = type.arrayLength < 0 || isDynamic(type.arrayChildren, memo)
    else if (type.isTuple()) dynamic = type.components.some(c => isDynamic(c, memo))
    else dynamic = false
    memo.set(type, dynamic)
    return dynamic
}

/**
 * What decoding `reply` as `types` costs ethers 6.16, in bytes copied, or
 * null once it passes `limit` or the reply does not decode as `types`. It
 * walks the reply the way ethers' TupleCoder, ArrayCoder and
 * DynamicBytesCoder read it, without building any value, and stops as soon
 * as the cost passes `limit`.
 */
export function replyDecodeCost(
    types: readonly ParamType[],
    reply: Uint8Array,
    limit = MAX_READ_DECODE_COST,
): number | null {
    const root = reply.length
    const memo = new Map<ParamType, boolean>()
    let cost = 0

    const charge = (bytes: number) => {
        cost += bytes
        if (cost > limit) throw new Refused()
    }
    // Reader.readBytes: the inflation check copies the whole reply.
    const read = (cur: Cursor, bytes: number) => {
        const aligned = Math.ceil(bytes / WORD) * WORD
        if (cur.pos + aligned > cur.length) throw new Refused()
        charge(root + aligned)
        cur.pos += aligned
    }
    const readIndex = (cur: Cursor): number => {
        const at = cur.start + cur.pos
        read(cur, WORD)
        for (let i = 0; i < WORD - 6; i++) if (reply[at + i] !== 0) throw new Refused()
        let value = 0
        for (let i = WORD - 6; i < WORD; i++) value = value * 256 + reply[at + i]
        return value
    }
    // Reader.subReader: a copy of the rest of the reader from `offset` on.
    const sub = (cur: Cursor, offset: number): Cursor => {
        const length = Math.max(0, cur.length - cur.pos - offset)
        charge(length)
        return { start: cur.start + cur.pos + offset, length, pos: 0 }
    }
    const unpack = (cur: Cursor, count: number, typeAt: (i: number) => ParamType) => {
        const base = sub(cur, 0)
        for (let i = 0; i < count; i++) {
            // Each element costs ethers a coder and a result slot, read or not.
            charge(WORD)
            const type = typeAt(i)
            if (isDynamic(type, memo)) decode(type, sub(base, readIndex(cur)))
            else decode(type, cur)
        }
    }
    const decode = (type: ParamType, cur: Cursor): void => {
        if (type.isTuple()) {
            const components = type.components
            unpack(cur, components.length, i => components[i])
        } else if (type.isArray()) {
            let count = type.arrayLength
            if (count < 0) {
                count = readIndex(cur)
                charge(cur.length)
                if (count * WORD > cur.length) throw new Refused()
            }
            const child = type.arrayChildren
            unpack(cur, count, () => child)
        } else if (type.baseType === "string" || type.baseType === "bytes") {
            read(cur, readIndex(cur))
        } else {
            read(cur, WORD)
        }
    }

    try {
        unpack({ start: 0, length: root, pos: 0 }, types.length, i => types[i])
        return cost
    } catch (e) {
        if (e instanceof Refused) return null
        throw e
    }
}

/**
 * Why the node does not decode `raw` as `types`, or null when it may: a
 * reply over MAX_READ_REPLY_BYTES, or one whose decode would cost more than
 * MAX_READ_DECODE_COST or does not fit `types`.
 */
export function readReplyRefusal(
    types: readonly ParamType[],
    raw: unknown,
): string | null {
    if (typeof raw !== "string") return "The call returned a reply that is not hex data"
    if (raw.length > 2 + 2 * MAX_READ_REPLY_BYTES) {
        return `The call returned over the ${MAX_READ_REPLY_BYTES} bytes a read may return`
    }
    if (!/^0x(?:[0-9a-fA-F]{2})*$/.test(raw)) {
        return "The call returned a reply that is not hex data"
    }
    if (replyDecodeCost(types, Buffer.from(raw.slice(2), "hex")) === null) {
        return "The call returned a reply too costly to decode, or one that does not match the method's outputs"
    }
    return null
}
