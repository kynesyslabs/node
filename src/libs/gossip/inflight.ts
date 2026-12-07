/**
 * Counts gossip validations in flight per topic and refuses a new one when
 * its topic is at its cap. Topics without a cap are never refused.
 */
export class TopicInflight {
    private readonly busy = new Map<string, number>()

    constructor(private readonly caps: Readonly<Record<string, number>>) {}

    claim(topic: string): boolean {
        const busy = this.busy.get(topic) ?? 0
        const cap = this.caps[topic]
        if (cap !== undefined && busy >= cap) return false
        this.busy.set(topic, busy + 1)
        return true
    }

    release(topic: string): void {
        const busy = (this.busy.get(topic) ?? 1) - 1
        if (busy <= 0) this.busy.delete(topic)
        else this.busy.set(topic, busy)
    }

    count(topic: string): number {
        return this.busy.get(topic) ?? 0
    }
}
