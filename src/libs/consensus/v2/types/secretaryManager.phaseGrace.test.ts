/**
 * A member that answers ping but never reports a gated phase must not cost a
 * phase timeout at every gated phase. Once a quorum has reported, the
 * secretary waits a short grace and releases the phase without the silent
 * member, and no later phase of the round waits for it again.
 */

import { beforeEach, describe, expect, jest, test } from "bun:test"
import { mockSecretaryDeps } from "./secretaryManager.testMocks"

const OUR_KEY = "0x" + "aa".repeat(32)
const B = "0x" + "11".repeat(32)
const C = "0x" + "22".repeat(32)
const SILENT = "0x" + "33".repeat(32)

const sharedState: Record<string, any> = {
    lastBlockNumber: 100,
    lastBlockHash: "hash-100",
    publicKeyHex: OUR_KEY,
    shardSize: 4,
    forkConfig: {},
}

mockSecretaryDeps(sharedState)
const realPeerlistMerge = await import("../routines/peerlistMerge")
jest.mock("../routines/peerlistMerge", () => ({
    ...realPeerlistMerge,
    computeMergedPeerlist: async () => [],
}))

const { default: SecretaryManager } = await import("./secretaryManager")

const GRACE_MS = 40

const phase = (currentPhase: number, waitStatus: boolean) => ({
    currentPhase,
    waitStatus,
    phases: {
        1: ["a", false],
        2: ["b", false],
        3: ["c", false],
        5: ["d", false],
        6: ["e", false],
    },
    blockReferenced: 101,
})

function member(identity: string) {
    return {
        identity,
        connection: { string: `http://${identity.slice(2, 6)}` },
        isLocalNode: identity === OUR_KEY,
        connect: async () => true,
        longCall: jest.fn(async () => ({
            result: 200,
            response: "ok",
            require_reply: false,
            extra: null,
        })),
    }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

function secretaryAt(ourPhase: number, ids: string[]) {
    const manager = SecretaryManager.getInstance(101, true) as any
    const members = Object.fromEntries(ids.map(id => [id, member(id)]))
    manager.shard = {
        CVSA: "seed",
        members: Object.values(members),
        validationPhases: Object.fromEntries(
            ids.map(id => [id, phase(ourPhase - 1, false)]),
        ),
        secretaryKey: OUR_KEY,
        blockRef: 101,
    }
    manager.ourKey = OUR_KEY
    manager.ourValidatorPhase = phase(ourPhase, true)
    manager.blockTimestamp = 1_000
    manager.mergedPeerlist = []
    manager.runSecretaryRoutine = true
    manager._phase_grace_ms = GRACE_MS
    return { manager, members }
}

beforeEach(() => {
    (SecretaryManager as any).instances.clear()
})

describe("SecretaryManager phase grace", () => {
    test("a quorum releases the phase after the grace, without the silent member", async () => {
        const { manager, members } = secretaryAt(3, [OUR_KEY, B, C, SILENT])
        for (const id of [OUR_KEY, B, C]) {
            await manager.receiveValidatorPhase(id, 3)
        }
        expect(manager.releasedPhase).toBe(0)
        expect(members[B].longCall).not.toHaveBeenCalled()

        await sleep(GRACE_MS * 3)

        expect(manager.releasedPhase).toBe(3)
        expect(manager.missedPhaseMembers.has(SILENT)).toBe(true)
        for (const id of [B, C]) {
            expect(members[id].longCall).toHaveBeenCalledTimes(1)
        }
        expect(members[SILENT].longCall).not.toHaveBeenCalled()
    })

    test("the next phase of the round does not wait for the member that missed one", async () => {
        const { manager, members } = secretaryAt(3, [OUR_KEY, B, C, SILENT])
        for (const id of [OUR_KEY, B, C]) {
            await manager.receiveValidatorPhase(id, 3)
        }
        await sleep(GRACE_MS * 3)
        expect(manager.releasedPhase).toBe(3)

        manager.ourValidatorPhase = phase(5, true)
        for (const id of [OUR_KEY, B]) {
            await manager.receiveValidatorPhase(id, 5)
        }
        const last = await manager.receiveValidatorPhase(C, 5)

        // Released on the last report from a member still taking part, with
        // no grace and no timeout.
        expect(last.greenlight).toBe(true)
        expect(manager.releasedPhase).toBe(5)
        expect(members[SILENT].longCall).not.toHaveBeenCalled()
    })

    test("a member that missed a phase is still answered when it reports", async () => {
        const { manager } = secretaryAt(3, [OUR_KEY, B, C, SILENT])
        for (const id of [OUR_KEY, B, C]) {
            await manager.receiveValidatorPhase(id, 3)
        }
        await sleep(GRACE_MS * 3)

        const late = await manager.receiveValidatorPhase(SILENT, 3)
        expect(late.greenlight).toBe(true)
        // A late report does not bring it back: otherwise it could cost the
        // grace again at every later phase.
        expect(manager.missedPhaseMembers.has(SILENT)).toBe(true)
    })

    test("a member that reported late is not waited for at the next phase", async () => {
        const { manager, members } = secretaryAt(3, [OUR_KEY, B, C, SILENT])
        for (const id of [OUR_KEY, B, C]) {
            await manager.receiveValidatorPhase(id, 3)
        }
        await sleep(GRACE_MS * 3)
        await manager.receiveValidatorPhase(SILENT, 3)

        manager.ourValidatorPhase = phase(5, true)
        for (const id of [OUR_KEY, B]) {
            await manager.receiveValidatorPhase(id, 5)
        }
        const last = await manager.receiveValidatorPhase(C, 5)
        expect(last.greenlight).toBe(true)
        expect(manager.releasedPhase).toBe(5)
        for (const id of [B, C]) expect(members[id].longCall).toHaveBeenCalled()
    })

    test("a missed member that reports the open phase in time is waited for again", async () => {
        const { manager } = secretaryAt(3, [OUR_KEY, B, C, SILENT])
        for (const id of [OUR_KEY, B, C]) {
            await manager.receiveValidatorPhase(id, 3)
        }
        await sleep(GRACE_MS * 3)

        manager.ourValidatorPhase = phase(5, true)
        await manager.receiveValidatorPhase(SILENT, 5)
        expect(manager.missedPhaseMembers.has(SILENT)).toBe(false)
        for (const id of [OUR_KEY, B, C]) {
            await manager.receiveValidatorPhase(id, 5)
        }
        expect(manager.releasedPhase).toBe(5)
    })

    test("a member that reports a phase ahead of ours costs one grace, not the phase timeout", async () => {
        const { manager, members } = secretaryAt(3, [OUR_KEY, B, C, SILENT])
        await manager.receiveValidatorPhase(SILENT, 6)
        for (const id of [OUR_KEY, B, C]) {
            await manager.receiveValidatorPhase(id, 3)
        }
        expect(manager.releasedPhase).toBe(0)

        await sleep(GRACE_MS * 3)
        expect(manager.releasedPhase).toBe(3)
        expect(manager.missedPhaseMembers.has(SILENT)).toBe(true)
        for (const id of [B, C]) expect(members[id].longCall).toHaveBeenCalledTimes(1)

        // Reporting the far phase again does not bring it back, so the next
        // phase is released on the others' reports with no grace.
        manager.ourValidatorPhase = phase(5, true)
        await manager.receiveValidatorPhase(SILENT, 6)
        for (const id of [OUR_KEY, B]) {
            await manager.receiveValidatorPhase(id, 5)
        }
        const last = await manager.receiveValidatorPhase(C, 5)
        expect(last.greenlight).toBe(true)
        expect(manager.releasedPhase).toBe(5)
    })

    test("a late reporter that goes silent again costs at most the grace", async () => {
        const { manager } = secretaryAt(3, [OUR_KEY, B, C, SILENT])
        for (const id of [OUR_KEY, B, C]) {
            await manager.receiveValidatorPhase(id, 3)
        }
        await sleep(GRACE_MS * 3)
        await manager.receiveValidatorPhase(SILENT, 3)

        manager.ourValidatorPhase = phase(5, true)
        for (const id of [OUR_KEY, B, C]) {
            await manager.receiveValidatorPhase(id, 5)
        }
        await sleep(GRACE_MS * 3)
        expect(manager.releasedPhase).toBe(5)
        expect(manager.missedPhaseMembers.has(SILENT)).toBe(true)
    })

    test("below a quorum no grace release happens", async () => {
        const { manager } = secretaryAt(3, [OUR_KEY, B, C, SILENT])
        for (const id of [OUR_KEY, B]) {
            await manager.receiveValidatorPhase(id, 3)
        }
        await sleep(GRACE_MS * 3)

        expect(manager.releasedPhase).toBe(0)
        expect(manager.missedPhaseMembers.size).toBe(0)
    })

    test("every member reporting releases at once and passes nobody over", async () => {
        const { manager } = secretaryAt(3, [OUR_KEY, B, C, SILENT])
        for (const id of [OUR_KEY, B, C, SILENT]) {
            await manager.receiveValidatorPhase(id, 3)
        }
        expect(manager.releasedPhase).toBe(3)
        await sleep(GRACE_MS * 3)
        expect(manager.missedPhaseMembers.size).toBe(0)
    })

    test("a member online but silent through a phase timeout is not waited for again", async () => {
        const { manager } = secretaryAt(3, [OUR_KEY, B, C, SILENT])
        manager._phase_grace_ms = 60_000
        for (const id of [OUR_KEY, B, C]) {
            await manager.receiveValidatorPhase(id, 3)
        }
        await manager.releaseAfterTimeout()

        expect(manager.missedPhaseMembers.has(SILENT)).toBe(true)
        expect(manager.unresponsiveMembers.has(SILENT)).toBe(false)
        manager.clearPhaseGrace()
    })
})
