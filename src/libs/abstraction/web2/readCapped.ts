/**
 * Reads a response body, refusing one larger than `maxBytes` without
 * holding more than that in memory.
 */
export async function readCapped(
    body: AsyncIterable<Uint8Array> | null,
    maxBytes: number,
    label = "Web2",
): Promise<Uint8Array<ArrayBuffer>> {
    if (!body) return new Uint8Array(0)
    const chunks: Uint8Array[] = []
    let received = 0
    // Leaving the loop early cancels the stream.
    for await (const chunk of body) {
        received += chunk.byteLength
        if (received > maxBytes) {
            throw new Error(`${label} response exceeds ${maxBytes} bytes`)
        }
        chunks.push(chunk)
    }
    const out = new Uint8Array(received)
    let offset = 0
    for (const chunk of chunks) {
        out.set(chunk, offset)
        offset += chunk.byteLength
    }
    return out
}
