import type { ParamType } from "ethers"

/** Largest EVM read reply, in bytes, the node decodes. */
export const MAX_READ_REPLY_BYTES = 64 * 1024

/** Bound reader copies, per-element decoding and address checksums together. */
export const MAX_READ_DECODE_COST = 64 * 1024 * 1024
const ELEMENT_COST = 8 * 1024
const ADDRESS_COST = 128 * 1024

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
 * What decoding `reply` as `types` costs ethers 6.16, in work units, or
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
    let elements = 0
    let payload = 0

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
            // Price each result slot against the expanded list, including repeated offsets.
            charge(ELEMENT_COST + WORD * ++elements)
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
            const length = readIndex(cur)
            // An honest encoding holds each value's bytes once, so its values
            // add up to no more than the reply. Offsets aliasing one value
            // would have ethers copy and decode it once per alias.
            payload += length
            if (payload > root) throw new Refused()
            read(cur, length)
        } else {
            if (type.baseType === "address") charge(ADDRESS_COST)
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
    budget?: { decodeCost: number },
): string | null {
    if (typeof raw !== "string") return "The call returned a reply that is not hex data"
    if (raw.length > 2 + 2 * MAX_READ_REPLY_BYTES) {
        return `The call returned over the ${MAX_READ_REPLY_BYTES} bytes a read may return`
    }
    if (!/^0x(?:[0-9a-fA-F]{2})*$/.test(raw)) {
        return "The call returned a reply that is not hex data"
    }
    const cost = replyDecodeCost(types, Buffer.from(raw.slice(2), "hex"), budget?.decodeCost)
    if (budget) budget.decodeCost -= cost ?? budget.decodeCost
    if (cost === null) {
        return "The call returned a reply too costly to decode, or one that does not match the method's outputs"
    }
    return null
}
