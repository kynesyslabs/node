/**
 * Round members are peer table entries, keyed by "0x" and lower-case hex.
 * A consensus request is signed under the key as its sender spells it, so a
 * secretary's greenlight and a member's phase report are matched to the
 * member's entry whatever letter case the sender writes its key in.
 */

import { afterAll, beforeEach, describe, expect, it, jest, mock, spyOn } from "bun:test"

const NOW = 1_700_000_000
const HEIGHT = 101
const SECRETARY = "0x" + "c3".repeat(32)
const MEMBER = "0x" + "b2".repeat(32)
const LIST = ["hash-1", "hash-2"]
const upper = (key: string) => "0x" + key.slice(2).toUpperCase()
const mixed = (key: string) => "0x" + key.slice(2, 34).toUpperCase() + key.slice(34)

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
const { peerIdentityKey } = await import("./peerHttpAuth")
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

// The peer table finds an entry by any spelling of its key
const peers = new Map<string, Member>()
const getPeer = spyOn(PeerManager.getInstance(), "getPeer").mockImplementation(
    ((identity: string) => peers.get(peerIdentityKey(identity))) as any,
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

describe("a greenlight from the secretary", () => {
    for (const [name, spelling] of [["upper", upper(SECRETARY)], ["mixed", mixed(SECRETARY)]]) {
        it(`is taken when the secretary signs it in ${name} case`, async () => {
            const { manager } = round(SECRETARY, TX_SET_PHASE)

            const res = await manageConsensusRoutines(spelling, {
                method: "greenlight",
                params: [HEIGHT, NOW, TX_SET_PHASE, null, LIST],
            })

            expect(res.result).toBe(200)
            expect(manager.releasedTxSet).toEqual(LIST)
        })
    }

    it("is still refused from a member in any spelling", async () => {
        const { manager } = round(SECRETARY, TX_SET_PHASE)

        const res = await manageConsensusRoutines(upper(MEMBER), {
            method: "greenlight",
            params: [HEIGHT, NOW, TX_SET_PHASE, null, LIST],
        })

        expect(res.result).toBe(401)
        expect(manager.releasedTxSet).toBeNull()
    })
})

describe("a member's phase report to the secretary", () => {
    for (const [name, spelling] of [["upper", upper(MEMBER)], ["mixed", mixed(MEMBER)]]) {
        it(`is recorded under the member's key when signed in ${name} case`, async () => {
            const { manager } = round(OURS, TX_SET_PHASE)
            manager.ownTxSet = [...LIST]
            Object.assign(manager, { releasedPhase: TX_SET_PHASE })

            const res = await manageConsensusRoutines(spelling, {
                method: "setValidatorPhase",
                params: [LAST_PHASE, "seed", HEIGHT],
            })

            expect(res.result).toBe(200)
            expect(manager.shard.validationPhases[MEMBER].currentPhase).toBe(LAST_PHASE)
            expect(manager.shard.validationPhases[MEMBER].waitStatus).toBe(true)
            expect(Object.keys(manager.shard.validationPhases).sort()).toEqual([MEMBER, OURS].sort())
        })
    }

    it("is still refused from outside the round in any spelling", async () => {
        round(OURS, TX_SET_PHASE)
        const outsider = "0x" + "e5".repeat(32)
        peers.set(outsider, member(outsider))

        const res = await manageConsensusRoutines(upper(outsider), {
            method: "setValidatorPhase",
            params: [LAST_PHASE, "seed", HEIGHT],
        })

        expect(res.result).toBe(401)
    })
})
