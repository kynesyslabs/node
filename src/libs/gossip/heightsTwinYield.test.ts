import { afterEach, describe, expect, it, mock, setSystemTime } from "bun:test"
import { mockCore } from "src/utilities/testSupport/coreMocks"

// Two live copies of one key each announce their own URL, and peers follow
// whichever heights record came last. A copy that has not signed a block
// since it started keeps quiet while it sees the other one.

mockCore({ publicKeyHex: "00", exposedUrl: "" })
const records = await import("./records")
mock.module("./records", () => ({
    ...records,
    buildHeightsRecord: async () => ({ height: 1, seq: 1 }),
}))
let signedHere = false
const signing = await import("src/libs/identity/signingRecord")
mock.module("src/libs/identity/signingRecord", () => ({
    ...signing,
    signedAnyBlockThisProcess: () => signedHere,
}))

const { default: GossipManager } = await import("./GossipManager")
const { reportTwin, __resetIdentityLiveness } = await import(
    "src/libs/peer/identityLiveness"
)

function fakeManager() {
    const sent: { topic: string }[] = []
    const self = {
        mayPublish: async () => true,
        logPublishSkipped: () => undefined,
        getListenAddr: () => null,
        getPeerId: () => "peer",
        readyInfo: { addrs: [] },
        lastStats: null,
        send: (msg: { topic: string }) => sent.push(msg),
    }
    const publish = () =>
        (GossipManager.prototype as any).publishOwnHeights.call(self)
    return { sent, publish }
}

afterEach(() => {
    signedHere = false
    __resetIdentityLiveness()
    setSystemTime()
})

describe("heights publishing with a second copy of the key", () => {
    it("a copy that has not signed yet stops announcing once it sees the other", async () => {
        const { sent, publish } = fakeManager()
        expect(await publish()).toBe(true)
        reportTwin("heights", "http://other:53550")
        expect(await publish()).toBe(false)
        expect(sent).toHaveLength(1)
    })

    it("the copy that signs keeps announcing its URL", async () => {
        const { sent, publish } = fakeManager()
        signedHere = true
        reportTwin("heights", "http://other:53550")
        expect(await publish()).toBe(true)
        expect(sent).toHaveLength(1)
    })

    it("announces again a minute after the other copy was last seen", async () => {
        const { publish } = fakeManager()
        setSystemTime(new Date(1_800_000_000_000))
        reportTwin("heights", "http://other:53550")
        expect(await publish()).toBe(false)
        setSystemTime(new Date(1_800_000_000_000 + 59_000))
        expect(await publish()).toBe(false)
        setSystemTime(new Date(1_800_000_000_000 + 61_000))
        expect(await publish()).toBe(true)
    })
})
