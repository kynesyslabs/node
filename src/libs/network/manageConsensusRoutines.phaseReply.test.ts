/**
 * A secretary signs its answer to a phase report over the nonce the member
 * sent with it, whatever the answer is: each status can end the member's
 * attempt. The member checks the signature against the secretary's key.
 */

import { afterAll, beforeEach, describe, expect, it, jest, mock, spyOn } from "bun:test"
import nacl from "tweetnacl"

const NOW = 1_700_000_000
const HEIGHT = 101
const MEMBER = "0x" + "b2".repeat(32)
const NONCE = "5a".repeat(16)
const nodeKeys = nacl.sign.keyPair()

let committee: string[] = []
const lanes: string[] = []
const realConsensusTime = await import("src/libs/consensus/routines/consensusTime")
const realNetworkAheadVeto = await import("src/libs/consensus/v2/routines/networkAheadVeto")
const realRoundCommittee = await import("src/libs/consensus/v2/routines/roundCommittee")
mock.module("src/libs/consensus/routines/consensusTime", () => ({
    ...realConsensusTime,
    checkConsensusTime: async () => true,
}))
mock.module("src/libs/consensus/v2/routines/networkAheadVeto", () => ({
    ...realNetworkAheadVeto,
    isNetworkAhead: async () => false,
}))
mock.module("src/libs/utils/calibrateTime", () => ({
    getNetworkTimestamp: () => NOW,
}))
mock.module("src/libs/consensus/v2/routines/roundCommittee", () => ({
    ...realRoundCommittee,
    __esModule: true,
    default: async () => ({
        members: committee.map(identity => ({ identity, connection: { string: "http://member" } })),
        seed: "seed",
        frozen: true,
    }),
}))
mock.module("src/libs/blockchain/validation/txValidatorPool", () => ({
    __esModule: true,
    default: {
        getInstance: () => ({
            sign: async (_algorithm: string, message: Uint8Array, lane?: string) => {
                lanes.push(lane ?? "general")
                return { signature: nacl.sign.detached(message, nodeKeys.secretKey) }
            },
            verify: async (signed: { message: Uint8Array; signature: Uint8Array; publicKey: Uint8Array }) =>
                nacl.sign.detached.verify(signed.message, signed.signature, signed.publicKey),
        }),
    },
}))

const { getSharedState } = await import("src/utilities/sharedState")
/* eslint-disable @typescript-eslint/naming-convention -- classes, read once the module mocks are in place */
const { default: SecretaryManager, phaseReplySignedBy } = await import("src/libs/consensus/v2/types/secretaryManager")
const { PeerManager } = await import("src/libs/peer")
const { Waiter } = await import("src/utilities/waiter")
/* eslint-enable @typescript-eslint/naming-convention */
const { emptyValidationPhase } = await import("src/libs/consensus/v2/types/validationStatusTypes")
const { default: manageConsensusRoutines } = await import("./manageConsensusRoutines")
const budget = await import("./phaseReplySignBudget")
const { phaseReplyProof } = await import("src/libs/consensus/v2/types/phaseReplyAuth")

getSharedState.keypair = { publicKey: nodeKeys.publicKey, privateKey: nodeKeys.secretKey } as any
const OURS = getSharedState.publicKeyHex

const member = (identity: string) => ({
    identity,
    connection: { string: `http://${identity.slice(2, 6)}` },
    isLocalNode: identity === OURS,
    longCall: jest.fn(async () => ({ result: 200, response: "ok", require_reply: false, extra: null })),
})
const phase = (currentPhase: number, waitStatus: boolean) => ({
    ...structuredClone(emptyValidationPhase),
    currentPhase,
    waitStatus,
})

const peers = new Map<string, ReturnType<typeof member>>()
const getPeer = spyOn(PeerManager.getInstance(), "getPeer").mockImplementation(
    ((identity: string) => peers.get(identity)) as any,
)
afterAll(() => {
    getPeer.mockRestore()
    getSharedState.inConsensusLoop = false
})

function round() {
    const manager = SecretaryManager.getInstance(HEIGHT, true)
    const members = [member(OURS), member(MEMBER)]
    peers.clear()
    for (const m of members) peers.set(m.identity, m)
    committee = members.map(m => m.identity)
    manager.shard = {
        CVSA: "seed",
        members,
        validationPhases: Object.fromEntries(members.map(m => [m.identity, phase(1, false)])),
        secretaryKey: OURS,
        blockRef: HEIGHT,
    } as any
    manager.ourValidatorPhase = phase(2, false) as any
    manager.blockTimestamp = NOW
    manager.runSecretaryRoutine = true
    return manager
}

/** The report the member checks the answer against; MEMBER's first report unless changed. */
const sent = (change: Record<string, unknown> = {}) => ({
    nonce: NONCE,
    member: MEMBER,
    phase: 1,
    seed: "seed",
    blockRef: HEIGHT,
    ...change,
})

const report = (from: string, params: unknown[]) =>
    manageConsensusRoutines(from, { method: "setValidatorPhase", params } as any)

beforeEach(() => {
    budget.resetPhaseReplySignBudget()
    lanes.length = 0
    ;(SecretaryManager as any).instances.clear()
    Waiter.preHeld.clear()
    getSharedState.lastBlockNumber = HEIGHT - 1
    getSharedState.inConsensusLoop = true
})

describe("the secretary's answer to a phase report with a nonce", () => {
    it("is signed over the nonce, and the member's check takes it", async () => {
        round()

        const res = await report(MEMBER, [1, "seed", HEIGHT, null, NONCE])

        expect(res.result).toBe(200)
        expect((res.extra as any).phaseReply.signature.type).toBe(getSharedState.signingAlgorithm)
        expect(await phaseReplySignedBy(OURS, sent(), res)).toBe(true)
    })

    it("signs a refusal too, keeping a text detail apart from the proof", async () => {
        round()
        const outsider = "0x" + "e5".repeat(32)
        peers.set(outsider, member(outsider))

        const refused = await report(outsider, [1, "seed", HEIGHT, null, NONCE])
        const stale = await report(MEMBER, [1, "seed", HEIGHT - 5, null, NONCE])

        expect(refused.result).toBe(401)
        expect((refused.extra as any).reason).toBe("committeeMismatch")
        expect(await phaseReplySignedBy(OURS, sent({ member: outsider }), refused)).toBe(true)
        expect(stale.result).toBe(400)
        expect(await phaseReplySignedBy(OURS, sent({ blockRef: HEIGHT - 5 }), stale)).toBe(true)
    })

    it("does not pass the member's check once edited, for another report, member or seed, or under another key", async () => {
        round()
        const res = await report(MEMBER, [1, "seed", HEIGHT, null, NONCE])
        const other = "0x" + Buffer.from(nacl.sign.keyPair().publicKey).toString("hex")

        expect(await phaseReplySignedBy(OURS, sent(), { ...res, result: 401 })).toBe(false)
        expect(
            await phaseReplySignedBy(OURS, sent(), {
                ...res,
                extra: { ...(res.extra as any), timestamp: NOW + 10 },
            }),
        ).toBe(false)
        expect(await phaseReplySignedBy(OURS, sent({ nonce: "0".repeat(32) }), res)).toBe(false)
        expect(await phaseReplySignedBy(OURS, sent({ phase: 2 }), res)).toBe(false)
        expect(await phaseReplySignedBy(other, sent(), res)).toBe(false)
        // Another member's report that copied this nonce, or another seed
        expect(await phaseReplySignedBy(OURS, sent({ member: "0x" + "e5".repeat(32) }), res)).toBe(false)
        expect(await phaseReplySignedBy(OURS, sent({ seed: "other" }), res)).toBe(false)
        // The member's own key in another spelling
        expect(await phaseReplySignedBy(OURS, sent({ member: MEMBER.slice(2).toUpperCase() }), res)).toBe(true)
    })
})

describe("a phase report without a nonce", () => {
    it("gets the answer unsigned, as older members expect", async () => {
        round()

        const res = await report(MEMBER, [1, "seed", HEIGHT])

        expect(res.result).toBe(200)
        expect("phaseReply" in (res.extra as any)).toBe(false)
        expect(await phaseReplySignedBy(OURS, sent(), res)).toBe(false)
    })
})

describe("signatures over phase report answers are bounded", () => {
    const signed = (res: any) => phaseReplyProof(res) !== null
    const outsider = () => "0x" + Buffer.from(nacl.sign.keyPair().publicKey).toString("hex")

    it("signs a member's answers on the consensus lane", async () => {
        round()

        const res = await report(MEMBER, [1, "seed", HEIGHT, null, NONCE])

        expect(signed(res)).toBe(true)
        expect(lanes).toEqual(["consensus"])
    })

    it("signs a few answers to one key in no round, off the consensus lane, then answers unsigned", async () => {
        round()
        const key = outsider()

        const answers = []
        for (let i = 0; i < budget.OUTSIDER_SIGN_BURST_PER_KEY + 3; i++) {
            answers.push(await report(key, [1, "seed", HEIGHT, null, NONCE]))
        }

        expect(answers.filter(signed)).toHaveLength(budget.OUTSIDER_SIGN_BURST_PER_KEY)
        expect(answers.every(a => a.result === 401)).toBe(true)
        expect(lanes.every(lane => lane === "general")).toBe(true)
    })

    it("signs answers to fresh keys in no round only up to a shared budget", async () => {
        round()

        const answers = []
        for (let i = 0; i < budget.OUTSIDER_SIGN_BURST + 10; i++) {
            answers.push(await report(outsider(), [1, "seed", HEIGHT, null, NONCE]))
        }

        expect(answers.filter(signed)).toHaveLength(budget.OUTSIDER_SIGN_BURST)
    })

    it("keeps signing a member's answers once outsiders spent theirs", async () => {
        round()
        for (let i = 0; i < budget.OUTSIDER_SIGN_BURST + 5; i++) {
            await report(outsider(), [1, "seed", HEIGHT, null, NONCE])
        }
        lanes.length = 0

        const res = await report(MEMBER, [1, "seed", HEIGHT, null, NONCE])

        expect(await phaseReplySignedBy(OURS, sent(), res)).toBe(true)
        expect(lanes).toEqual(["consensus"])
    })

    it("signs answers to no round when this node holds none, within the outsider budget", async () => {
        const answers = []
        for (let i = 0; i < budget.OUTSIDER_SIGN_BURST + 4; i++) {
            answers.push(await report(outsider(), [1, "seed", HEIGHT, null, NONCE]))
        }

        expect(answers[0].response).toBe("Secretary manager not found")
        expect(answers.filter(signed)).toHaveLength(budget.OUTSIDER_SIGN_BURST)
    })

    it("bounds a member's signatures too", async () => {
        round()

        const answers = []
        for (let i = 0; i < budget.MEMBER_SIGN_BURST + 3; i++) {
            answers.push(await report(MEMBER, [1, "seed", HEIGHT - 5, null, NONCE]))
        }

        expect(answers.filter(signed)).toHaveLength(budget.MEMBER_SIGN_BURST)
    })
})
