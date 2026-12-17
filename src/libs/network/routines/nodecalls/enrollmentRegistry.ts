import { constants } from "node:fs"
import { open, stat, type FileHandle } from "node:fs/promises"
import { join, parse, resolve, sep } from "node:path"
import Chain from "src/libs/blockchain/chain"
import { parseBoundedJson } from "../../boundedJson"
import { uniqueMembers } from "./enrollmentJson"

const MAX_FILE_BYTES = 1024 * 1024
const { O_RDONLY, O_NOFOLLOW, O_DIRECTORY, O_NONBLOCK } = constants

// Walk from the root with pinned directory descriptors on Linux. No path
// component supplied by the operator may be a symlink, including the leaf.
// Nonblocking open lets us reject a FIFO without waiting for a writer.
async function openRegistry(path: string): Promise<FileHandle | null> {
    if (!O_NOFOLLOW || !O_DIRECTORY) throw new Error("No no-follow support for enrollment registry")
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
            // An unavailable descriptor filesystem is a read error, never
            // evidence that an operator has an empty registry.
            if (directory && process.platform === "linux") await stat(base)
            return null
        }
        throw error
    } finally {
        await directory?.close()
    }
}

async function readRows(file: FileHandle, size: number): Promise<unknown[]> {
    if (size > MAX_FILE_BYTES) throw new Error("Enrollment registry too large")
    const bytes = Buffer.alloc(size + 1)
    let offset = 0
    while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
        if (!bytesRead) break
        offset += bytesRead
    }
    if (offset !== size) throw new Error("Enrollment registry changed")
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size))
    const rows = parseBoundedJson<unknown>(text, { maxDepth: 6 })
    if (!Array.isArray(rows) || !uniqueMembers(text, rows)) throw new Error("Invalid enrollment registry")
    return rows
}

// Bracket the single published head read with checks on the same local
// snapshot. An atomic replacement during the read is a retry, never a mix.
export async function enrollmentSnapshot(path: string | undefined) {
    if (!path) return { block: await Chain.getLastBlock(), rows: [] }
    const file = await openRegistry(path)
    try {
        const before = await file?.stat({ bigint: true })
        if (before && !before.isFile()) throw new Error("Expected a regular enrollment registry")
        const rows = file ? await readRows(file, Number(before.size)) : []
        const block = await Chain.getLastBlock()
        const current = await openRegistry(path)
        try {
            const after = await current?.stat({ bigint: true })
            if (
                before?.dev !== after?.dev || before?.ino !== after?.ino ||
                before?.size !== after?.size || before?.ctimeNs !== after?.ctimeNs ||
                before?.mtimeNs !== after?.mtimeNs
            ) throw new Error("Enrollment registry changed")
        } finally {
            await current?.close()
        }
        return { block, rows }
    } finally {
        await file?.close()
    }
}
