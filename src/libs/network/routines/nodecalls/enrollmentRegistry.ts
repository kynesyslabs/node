import { constants } from "node:fs"
import { open, type FileHandle } from "node:fs/promises"
import { join, parse, resolve, sep } from "node:path"
import Chain from "src/libs/blockchain/chain"
import { getSharedState } from "src/utilities/sharedState"
import { parseBoundedJson } from "../../boundedJson"
import { uniqueMembers } from "./enrollmentJson"

const MAX_FILE_BYTES = 1024 * 1024
const { O_RDONLY, O_NOFOLLOW, O_DIRECTORY, O_NONBLOCK } = constants

export class EnrollmentRegistryMissing extends Error {}

// Walk from the root with pinned directory descriptors on Linux. No path
// component supplied by the operator may be a symlink, including the leaf.
// Nonblocking open lets us reject a FIFO without waiting for a writer.
async function openEnrollmentFile(path: string): Promise<FileHandle> {
    if (!O_NOFOLLOW || !O_DIRECTORY) throw new Error("No no-follow support for enrollment file")
    const absolute = resolve(path)
    const cwd = process.cwd() + sep
    const root = absolute.startsWith(cwd) ? cwd : parse(absolute).root
    const parts = absolute.slice(root.length).split(sep)
    const name = parts.pop()
    let directory: FileHandle | undefined
    let base = root
    try {
        for (const part of parts) {
            const next = join(base, part)
            const parent = directory
            directory = await open(next, O_RDONLY | O_NOFOLLOW | O_DIRECTORY)
            await parent?.close()
            base = process.platform === "linux" ? `/proc/self/fd/${directory.fd}` : next
        }
        return await open(join(base, name), O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            throw new EnrollmentRegistryMissing()
        }
        throw error
    } finally {
        await directory?.close()
    }
}

async function readJson(file: FileHandle, size: number): Promise<unknown> {
    if (size > MAX_FILE_BYTES) throw new Error("Enrollment file too large")
    const bytes = Buffer.alloc(size + 1)
    let offset = 0
    while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
        if (!bytesRead) break
        offset += bytesRead
    }
    if (offset !== size) throw new Error("Enrollment file changed")
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size))
    const value = parseBoundedJson<unknown>(text, { maxDepth: 6 })
    if (!uniqueMembers(text, value)) throw new Error("Duplicate enrollment member")
    return value
}

export async function readEnrollmentProfile(path: string): Promise<unknown> {
    const file = await openEnrollmentFile(path)
    try {
        const stat = await file.stat()
        if (!stat.isFile()) throw new Error("Expected a regular enrollment profile")
        return await readJson(file, stat.size)
    } finally {
        await file.close()
    }
}

// getLastBlock falls back to the highest stored row at zero. A committed
// successor may still be waiting for publication. Pin the published number
// and hash together so a replacement at the same height cannot be signed.
async function publishedBlock() {
    const { lastBlockNumber: height, lastBlockHash: hash } = getSharedState
    if (!hash || !Number.isSafeInteger(height) || height < 0 || Object.is(height, -0)) return null
    const block = await Chain.getBlockByNumber(height)
    return block?.number === height && block.hash === hash ? block : null
}

// Bracket the single published head read with checks on the same local
// snapshot. An atomic replacement during the read is a retry, never a mix.
export async function enrollmentSnapshot(path: string | undefined) {
    if (!path) return { block: await publishedBlock(), rows: [] }
    const file = await openEnrollmentFile(path)
    try {
        const before = await file.stat({ bigint: true })
        if (!before.isFile()) throw new Error("Expected a regular enrollment registry")
        const rows = await readJson(file, Number(before.size))
        if (!Array.isArray(rows)) throw new Error("Invalid enrollment registry")
        const block = await publishedBlock()
        const current = await openEnrollmentFile(path)
        try {
            const after = await current.stat({ bigint: true })
            if (
                before.dev !== after.dev || before.ino !== after.ino ||
                before.size !== after.size || before.ctimeNs !== after.ctimeNs ||
                before.mtimeNs !== after.mtimeNs
            ) throw new Error("Enrollment registry changed")
        } finally {
            await current.close()
        }
        return { block, rows }
    } finally {
        await file.close()
    }
}
