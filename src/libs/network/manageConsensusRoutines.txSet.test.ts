/**
 * Under `releasedTxSet` the transaction list of a round travels with the
 * secretary's phase 4 messages. On the network these are the greenlight a
 * member receives and the answer to the phase 4 report it sent. Both carry
 * the list, the empty one included, and no other phase's message does.
 */

import { afterAll, beforeEach, describe, expect, it, jest, mock, spyOn } from "bun:test"

const NOW = 1_700_000_000
const HEIGHT = 101
const SECRETARY = "0x" + "c3".repeat(32)
const MEMBER = "0x" + "b2".repeat(32)
const LIST = ["hash-1", "hash-2"]

let committee: string[] = []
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

const { getSharedState } = await import("src/utilities/sharedState")
/* eslint-disable @typescript-eslint/naming-convention -- classes, read once the module mocks are in place */
const { default: SecretaryManager } = await import("src/libs/consensus/v2/types/secretaryManager")
const { PeerManager } = await import("src/libs/peer")
const { Waiter } = await import("src/utilities/waiter")
/* eslint-enable @typescript-eslint/naming-convention */
const { LAST_PHASE, TX_SET_PHASE, emptyValidationPhase } = await import("src/libs/consensus/v2/types/validationStatusTypes")
const { resetRoundTxs, untakenTxs } = await import("src/libs/consensus/v2/routines/roundTxs")
const { default: manageConsensusRoutines } = await import("./manageConsensusRoutines")

getSharedState.keypair = { publicKey: new Uint8Array(32).fill(0xa1), privateKey: new Uint8Array(64) } as any
const OURS = getSharedState.publicKeyHex

type Member = { identity: string; connection: { string: string }; isLocalNode: boolean; longCall: ReturnType<typeof jest.fn> }
const member = (identity: string): Member => ({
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

const peers = new Map<string, Member>()
const getPeer = spyOn(PeerManager.getInstance(), "getPeer").mockImplementation(
    ((identity: string) => peers.get(identity)) as any,
)
afterAll(() => {
    getPeer.mockRestore()
    getSharedState.inConsensusLoop = false
})

function round(secretaryKey: string, ourPhase: number) {
    const manager = SecretaryManager.getInstance(HEIGHT, true)
    const members = [member(secretaryKey), member(secretaryKey === OURS ? MEMBER : OURS)]
    peers.clear()
    for (const m of members) peers.set(m.identity, m)
    committee = members.map(m => m.identity)
    manager.shard = {
        CVSA: "seed",
        members,
        validationPhases: Object.fromEntries(members.map(m => [m.identity, phase(3, false)])),
        secretaryKey,
        blockRef: HEIGHT,
    } as any
    manager.ourValidatorPhase = phase(ourPhase, true) as any
    manager.blockTimestamp = NOW
    manager.mergedPeerlist = []
    manager.runSecretaryRoutine = true
    return { manager, members }
}

beforeEach(() => {
    (SecretaryManager as any).instances.clear()
    Waiter.preHeld.clear()
    getSharedState.lastBlockNumber = HEIGHT - 1
    // A round is running: the handler answers without starting one
    getSharedState.inConsensusLoop = true
})

describe("the phase 4 greenlight a member receives", () => {
    for (const list of [LIST, []]) {
        it(`gives the round the secretary's list of ${list.length} transactions`, async () => {
            const { manager } = round(SECRETARY, TX_SET_PHASE)

            // An absent peerlist arrives as null
            const res = await manageConsensusRoutines(SECRETARY, {
                method: "greenlight",
                params: [HEIGHT, NOW, TX_SET_PHASE, null, list],
            })

            expect(res.result).toBe(200)
            expect(manager.releasedTxSet).toEqual(list)
            expect(manager.resolveTxSet()).toEqual(list)
        })
    }

    it("is taken from the secretary only", async () => {
        const { manager } = round(SECRETARY, TX_SET_PHASE)

        const res = await manageConsensusRoutines(MEMBER, {
            method: "greenlight",
            params: [HEIGHT, NOW, TX_SET_PHASE, null, LIST],
        })

        expect(res.result).toBe(401)
        expect(manager.releasedTxSet).toBeNull()
    })

    it("does not give the round a list with another phase's greenlight", async () => {
        const { manager } = round(SECRETARY, 6)

        const res = await manageConsensusRoutines(SECRETARY, {
            method: "greenlight",
            params: [HEIGHT, NOW, 6, null, LIST],
        })

        expect(res.result).toBe(200)
        expect(manager.releasedTxSet).toBeNull()
    })
})

describe("the secretary's answer to a member's phase report", () => {
    for (const list of [LIST, []]) {
        it(`carries its list of ${list.length} transactions once phase 4 is released, as the greenlight does`, async () => {
            const { manager, members } = round(OURS, TX_SET_PHASE)
            const candidate = { height: HEIGHT, attempt: NOW, secretary: OURS, parent: "hash-9", lock: null }
            manager.keepCandidate(candidate)
            manager.ownTxSet = [...list]
            Object.assign(manager, { releasedPhase: TX_SET_PHASE })

            const res = await manageConsensusRoutines(MEMBER, {
                method: "setValidatorPhase",
                params: [TX_SET_PHASE, "seed", HEIGHT],
            })
            await new Promise(resolve => setTimeout(resolve, 10))

            expect(res.result).toBe(200)
            expect((res.extra as any).greenlight).toBe(true)
            expect((res.extra as any).txSet).toEqual(list)
            expect((res.extra as any).candidate).toEqual(candidate)
            const greenlight = (members[1].longCall.mock.calls[0][0] as any).params[0]
            expect(greenlight.method).toBe("greenlight")
            expect(greenlight.params).toEqual([HEIGHT, NOW, TX_SET_PHASE, undefined, list, candidate])
        })
    }

    it("carries no list before we judged our own pool, and does not release the member", async () => {
        const { members } = round(OURS, 3)
        Object.assign(SecretaryManager.getInstance(HEIGHT), { releasedPhase: 3 })

        const res = await manageConsensusRoutines(MEMBER, {
            method: "setValidatorPhase",
            params: [TX_SET_PHASE, "seed", HEIGHT],
        })
        await new Promise(resolve => setTimeout(resolve, 10))

        expect(res.result).toBe(200)
        expect((res.extra as any).greenlight).toBe(false)
        expect("txSet" in (res.extra as any)).toBe(false)
        expect(members[1].longCall).not.toHaveBeenCalled()
    })

    it("carries no list for another phase", async () => {
        const { manager } = round(OURS, 6)
        manager.ownTxSet = [...LIST]
        Object.assign(manager, { releasedPhase: TX_SET_PHASE })

        const res = await manageConsensusRoutines(MEMBER, {
            method: "setValidatorPhase",
            params: [3, "seed", HEIGHT],
        })
        await new Promise(resolve => setTimeout(resolve, 10))

        expect((res.extra as any).greenlight).toBe(true)
        expect("txSet" in (res.extra as any)).toBe(false)
    })
})

describe("a member's last phase report to the secretary", () => {
    beforeEach(() => resetRoundTxs())

    it("names the listed transactions it could not forge, which the next list at that height leaves out", async () => {
        const { manager } = round(OURS, TX_SET_PHASE)
        manager.ownTxSet = [...LIST]
        Object.assign(manager, { releasedPhase: TX_SET_PHASE })

        const res = await manageConsensusRoutines(MEMBER, {
            method: "setValidatorPhase",
            params: [LAST_PHASE, "seed", HEIGHT, [LIST[1], "0xnotlisted"]],
        })

        expect(res.result).toBe(200)
        // The member is at its last phase: the round does not wait out a timeout for it
        expect(manager.shard.validationPhases[MEMBER].currentPhase).toBe(LAST_PHASE)
        expect(manager.shard.validationPhases[MEMBER].waitStatus).toBe(true)
        expect([...untakenTxs(HEIGHT, 1)]).toEqual([LIST[1]])
    })

    it("names nothing at another phase, and nothing from outside the round", async () => {
        const { manager } = round(OURS, TX_SET_PHASE)
        manager.ownTxSet = [...LIST]
        Object.assign(manager, { releasedPhase: TX_SET_PHASE })

        await manageConsensusRoutines(MEMBER, {
            method: "setValidatorPhase",
            params: [TX_SET_PHASE, "seed", HEIGHT, [LIST[1]]],
        })
        const outsider = "0x" + "e5".repeat(32)
        peers.set(outsider, member(outsider))
        const res = await manageConsensusRoutines(outsider, {
            method: "setValidatorPhase",
            params: [LAST_PHASE, "seed", HEIGHT, [LIST[1]]],
        })

        expect(res.result).toBe(401)
        expect(untakenTxs(HEIGHT, 1).size).toBe(0)
    })
})
