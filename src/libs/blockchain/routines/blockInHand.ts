/** Heights whose next block some path is already verifying or adopting. */
const held = new Map<number, { count: number; done: Promise<void>; finish: () => void }>()

/** Marks `height` as in hand until the returned function is called. */
export function holdHeight(height: number): () => void {
    let entry = held.get(height)
    if (!entry) {
        let finish!: () => void
        const done = new Promise<void>(resolve => (finish = resolve))
        entry = { count: 0, done, finish }
        held.set(height, entry)
    }
    entry.count++
    let released = false
    return () => {
        if (released) return
        released = true
        if (--entry.count > 0) return
        held.delete(height)
        entry.finish()
    }
}

/** Resolves once nobody holds `height`; null when nobody does now. */
export function heightInHand(height: number): Promise<void> | null {
    return held.get(height)?.done ?? null
}
