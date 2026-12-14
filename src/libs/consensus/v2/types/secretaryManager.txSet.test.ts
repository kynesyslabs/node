/**
 * Under `releasedTxSet` the secretary's phase 4 greenlight carries the
 * ordered transaction hashes it judged for the round's block: the same list
 * to every member, released as soon as the secretary holds it, and again to
 * a member that reports phase 4 later. A member keeps a well-formed list.
 * Its last phase report names the listed transactions it could not forge,
 * and the secretary leaves those out of its next list at that height.
 */

import { beforeEach, describe, expect, jest, mock, test } from "bun:test"
import { mockSecretaryDeps } from "./secretaryManager.testMocks"

const OUR_KEY = "0x" + "aa".repeat(32)
const MEMBER_A = "0x" + "11".repeat(32)
const MEMBER_B = "0x" + "22".repeat(32)
const SECRETARY = "0x" + "33".repeat(32)
const NOW = 1_700_000_000
const LIST = ["hash-1", "hash-2", "hash-3"]

const sharedState: Record<string, any> = {
    lastBlockNumber: 100,
    lastBlockHash: "hash-100",
    publicKeyHex: OUR_KEY,
    shardSize: 4,
    forkConfig: {},
}

mockSecretaryDeps(sharedState)
mock.module("src/libs/utils/calibrateTime", () => ({
    getNetworkTimestamp: () => NOW,
}))
const realPeerlistMerge = await import("../routines/peerlistMerge")
mock.module("../routines/peerlistMerge", () => ({
    ...realPeerlistMerge,
    computeMergedPeerlist: async () => [],
}))

/* eslint-disable @typescript-eslint/naming-convention -- classes, read once the module mocks are in place */
const { default: SecretaryManager, parseReleasedTxSet } = await import("./secretaryManager")
const { Waiter } = await import("src/utilities/waiter")
/* eslint-enable @typescript-eslint/naming-convention */
const { LAST_PHASE, TX_SET_PHASE } = await import("./validationStatusTypes")
const { endRoundTxs, holdRoundTxs, noteOwnUntakenTxs, noteUntakenReport, resetRoundTxs, untakenTxs } = await import("../routines/roundTxs")
const { BLOCK_MAX_TXS } = await import("src/utilities/constants")

type Member = {
    identity: string
    connection: { string: string }
    isLocalNode: boolean
    longCall: ReturnType<typeof jest.fn>
}

const phase = (currentPhase: number, waitStatus: boolean) => ({
    currentPhase,
    waitStatus,
    phases: { 1: ["a", true], 3: ["b", true], 4: ["c", false], 6: ["d", false] },
    blockReferenced: 101,
})

function member(identity: string): Member {
    return {
        identity,
        connection: { string: `http://${identity.slice(2, 6)}` },
        isLocalNode: identity === OUR_KEY,
        longCall: jest.fn(async () => ({
            result: 200,
            response: "ok",
            require_reply: false,
            extra: null,
        })),
    }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const greenlightParams = (m: Member, call = 0) => (m.longCall.mock.calls[call][0] as any).params[0].params

/** We are the secretary; the round released phase 3 and we judged our pool. */
function secretaryRound(phases: Record<string, ReturnType<typeof phase>>) {
    const manager = SecretaryManager.getInstance(101, true)
    const members: Record<string, Member> = {}
    for (const id of Object.keys(phases)) members[id] = member(id)
    manager.shard = {
        CVSA: "seed",
        members: Object.values(members),
        validationPhases: phases,
        secretaryKey: OUR_KEY,
        blockRef: 101,
    } as any
    manager.ourKey = OUR_KEY
    manager.ourValidatorPhase = phase(TX_SET_PHASE, true) as any
    manager.blockTimestamp = NOW
    manager.mergedPeerlist = []
    manager.ownTxSet = [...LIST]
    Object.assign(manager, { releasedPhase: 3 })
    return { manager, members }
}

/** We are a member waiting at phase 4 for the secretary's list. */
function memberRound() {
    const manager = SecretaryManager.getInstance(101, true)
    manager.shard = {
        CVSA: "seed",
        members: [member(SECRETARY), member(OUR_KEY)],
        validationPhases: {},
        secretaryKey: SECRETARY,
        blockRef: 101,
    } as any
    manager.ourValidatorPhase = phase(TX_SET_PHASE, true) as any
    manager.blockTimestamp = NOW
    manager.ownTxSet = ["own-1"]
    return manager
}

beforeEach(() => {
    (SecretaryManager as any).instances.clear()
    Waiter.preHeld.clear()
})

describe("the secretary's phase 4 release", () => {
    test("carries its list to the members at phase 4 without waiting for the others", async () => {
        const { manager, members } = secretaryRound({
            [OUR_KEY]: phase(3, false),
            [MEMBER_A]: phase(TX_SET_PHASE, true),
            [MEMBER_B]: phase(3, false),
        })

        const answer = await manager.receiveValidatorPhase(OUR_KEY, TX_SET_PHASE)
        await sleep(10)

        expect(answer.greenlight).toBe(true)
        for (const id of [OUR_KEY, MEMBER_A]) {
            expect(members[id].longCall).toHaveBeenCalledTimes(1)
            expect(greenlightParams(members[id])).toEqual([101, NOW, TX_SET_PHASE, undefined, LIST])
        }
        // Still judging its pool: it is answered when it reports
        expect(members[MEMBER_B].longCall).not.toHaveBeenCalled()
    })

    test("is sent again, with the same list, to a member that reports phase 4 later", async () => {
        const { manager, members } = secretaryRound({
            [OUR_KEY]: phase(3, false),
            [MEMBER_A]: phase(TX_SET_PHASE, true),
            [MEMBER_B]: phase(3, false),
        })
        const candidate = { height: 101, attempt: NOW, secretary: OUR_KEY, parent: "hash-100", lock: null }
        manager.keepCandidate(candidate)
        await manager.receiveValidatorPhase(OUR_KEY, TX_SET_PHASE)
        await sleep(10)

        const answer = await manager.receiveValidatorPhase(MEMBER_B, TX_SET_PHASE)
        await sleep(10)

        expect(answer.greenlight).toBe(true)
        expect(greenlightParams(members[MEMBER_B])).toEqual([101, NOW, TX_SET_PHASE, undefined, LIST, candidate])
        expect(greenlightParams(members[MEMBER_A])).toEqual(greenlightParams(members[MEMBER_B]))
        // What the answer to its report carries
        expect(manager.txSetForPhase(TX_SET_PHASE)).toEqual(LIST)
        // The first release is not repeated to the members it reached
        expect(members[MEMBER_A].longCall).toHaveBeenCalledTimes(1)
    })

    test("waits for our own list: a member at phase 4 is not released before we judged our pool", async () => {
        const { manager, members } = secretaryRound({
            [OUR_KEY]: phase(3, false),
            [MEMBER_A]: phase(3, false),
        })
        manager.ourValidatorPhase = phase(3, false) as any
        manager.ownTxSet = null

        const answer = await manager.receiveValidatorPhase(MEMBER_A, TX_SET_PHASE)
        await sleep(10)

        expect(answer.greenlight).toBe(false)
        expect(members[MEMBER_A].longCall).not.toHaveBeenCalled()
    })

    test("leaves the other phases as they were: phase 6 waits for every member", async () => {
        const { manager, members } = secretaryRound({
            [OUR_KEY]: phase(TX_SET_PHASE, false),
            [MEMBER_A]: phase(TX_SET_PHASE, false),
            [MEMBER_B]: phase(TX_SET_PHASE, false),
        })
        Object.assign(manager, { releasedPhase: TX_SET_PHASE })

        const answer = await manager.receiveValidatorPhase(MEMBER_A, 6)
        await sleep(10)

        expect(answer.greenlight).toBe(false)
        expect(members[MEMBER_A].longCall).not.toHaveBeenCalled()
        expect(manager.txSetForPhase(6)).toBeNull()
        expect(manager.txSetForPhase(3)).toBeNull()
    })
})

describe("a member's phase 4 greenlight", () => {
    test("keeps the secretary's list, and the round forges it", async () => {
        const manager = memberRound()

        expect(await manager.receiveGreenLight(NOW, TX_SET_PHASE, undefined, LIST)).toBe(true)

        expect(manager.releasedTxSet).toEqual(LIST)
        expect(manager.resolveTxSet()).toEqual(LIST)
    })

    test("gives the round no list when the greenlight carries none or a malformed one", async () => {
        for (const list of [undefined, null, "hash-1", [1, 2], ["hash-1", "hash-1"], [""]]) {
            (SecretaryManager as any).instances.clear()
            Waiter.preHeld.clear()
            const manager = memberRound()

            await manager.receiveGreenLight(NOW, TX_SET_PHASE, undefined, list)

            expect(manager.releasedTxSet).toBeNull()
            // The round decides what follows: a locked block is still forged
            expect(manager.resolveTxSet()).toBeNull()
        }
    })

    test("leaves the list of an earlier round that arrives before this round's timestamp is set, and keeps waiting", async () => {
        const manager = memberRound()
        manager.blockTimestamp = null
        const waiterKey = Waiter.keys.GREEN_LIGHT + 101 + TX_SET_PHASE
        const wait = Waiter.wait(waiterKey, 5_000)

        expect(await manager.receiveGreenLight(NOW - 30, TX_SET_PHASE, undefined, ["earlier-1"])).toBe(false)

        expect(manager.releasedTxSet).toBeNull()
        expect(manager.resolveTxSet()).toBeNull()
        expect(manager.blockTimestamp).toBeNull()
        expect(Waiter.isWaiting(waiterKey)).toBe(true)
        expect(Waiter.preHeld.has(waiterKey)).toBe(false)

        // This round's own release still reaches the same wait
        manager.blockTimestamp = NOW
        expect(await manager.receiveGreenLight(NOW, TX_SET_PHASE, undefined, LIST)).toBe(true)
        expect(await wait).toBe(NOW)
        expect(manager.resolveTxSet()).toEqual(LIST)
    })

    test("does not hold the wait open in advance for the list of an earlier round", async () => {
        const manager = memberRound()
        manager.ourValidatorPhase = phase(3, false) as any
        manager.blockTimestamp = null
        const waiterKey = Waiter.keys.GREEN_LIGHT + 101 + TX_SET_PHASE

        expect(await manager.receiveGreenLight(NOW - 30, TX_SET_PHASE, undefined, ["earlier-1"])).toBe(false)

        expect(manager.releasedTxSet).toBeNull()
        expect(manager.blockTimestamp).toBeNull()
        expect(Waiter.preHeld.has(waiterKey)).toBe(false)
    })

    test("keeps the list of its own round and resolves the wait with that round's timestamp", async () => {
        const manager = memberRound()
        const waiterKey = Waiter.keys.GREEN_LIGHT + 101 + TX_SET_PHASE
        const wait = Waiter.wait(waiterKey, 5_000)

        expect(await manager.receiveGreenLight(NOW, TX_SET_PHASE, undefined, LIST)).toBe(true)

        expect(await wait).toBe(NOW)
        expect(manager.releasedTxSet).toEqual(LIST)
    })

    test("keeps the list of its own round and holds the wait open in advance when it is not at phase 4 yet", async () => {
        const manager = memberRound()
        manager.ourValidatorPhase = phase(3, false) as any
        const waiterKey = Waiter.keys.GREEN_LIGHT + 101 + TX_SET_PHASE

        expect(await manager.receiveGreenLight(NOW, TX_SET_PHASE, undefined, LIST)).toBe(true)

        expect(manager.releasedTxSet).toEqual(LIST)
        expect(Waiter.preHeld.get(waiterKey)).toBe(NOW)
    })

    test("a phase 4 greenlight without a list is handled as before, whatever its timestamp", async () => {
        const manager = memberRound()
        manager.blockTimestamp = null
        const waiterKey = Waiter.keys.GREEN_LIGHT + 101 + TX_SET_PHASE
        const wait = Waiter.wait(waiterKey, 5_000)

        expect(await manager.receiveGreenLight(NOW - 30, TX_SET_PHASE)).toBe(true)

        expect(await wait).toBe(NOW - 30)
        expect(manager.blockTimestamp).toBe(NOW - 30)
        expect(manager.releasedTxSet).toBeNull()
    })

    test("does not read a list off another phase's greenlight", async () => {
        const manager = memberRound()
        manager.ourValidatorPhase = phase(3, true) as any

        await manager.receiveGreenLight(NOW, 3, undefined, LIST)

        expect(manager.releasedTxSet).toBeNull()
    })

    test("the secretary forges its own list", () => {
        const { manager } = secretaryRound({ [OUR_KEY]: phase(TX_SET_PHASE, true) })
        manager.releasedTxSet = ["another"]
        expect(manager.resolveTxSet()).toEqual(LIST)
    })
})

const NONCE = expect.stringMatching(/^[0-9a-f]{32}$/)

describe("a member's last phase report", () => {
    const reportParams = async (manager: InstanceType<typeof SecretaryManager>, reportedPhase: number) => {
        const secretary = manager.shard.members[0] as unknown as Member
        secretary.longCall = jest.fn(async () => ({
            result: 200,
            response: "ok",
            require_reply: false,
            extra: { greenlight: false, timestamp: NOW, blockRef: 101 },
        }))
        manager.ourValidatorPhase = phase(reportedPhase, true) as any
        const sent = manager.sendOurValidatorPhaseToSecretary(1)
        await sleep(10)
        await manager.receiveGreenLight(NOW, reportedPhase, undefined, LIST)
        await sent
        return (secretary.longCall.mock.calls[0][0] as any).params[0].params
    }

    test("names the listed transactions this member could not forge", async () => {
        const manager = memberRound()
        manager.untakenTxs = ["hash-2"]

        expect(await reportParams(manager, LAST_PHASE)).toEqual([LAST_PHASE, "seed", 101, ["hash-2"], NONCE])
    })

    test("has the fields it always had when the member forged the list", async () => {
        const manager = memberRound()

        // The untaken list's place stays empty, before the nonce the answer is signed over
        expect(await reportParams(manager, LAST_PHASE)).toEqual([LAST_PHASE, "seed", 101, null, NONCE])
    })

    test("is the only report that names them", async () => {
        const manager = memberRound()
        manager.untakenTxs = ["hash-2"]

        expect(await reportParams(manager, TX_SET_PHASE)).toEqual([TX_SET_PHASE, "seed", 101, null, NONCE])
    })
})

describe("a member's first phase report", () => {
    beforeEach(() => resetRoundTxs())

    const firstReport = async (manager: InstanceType<typeof SecretaryManager>) => {
        const secretary = manager.shard.members[0] as unknown as Member
        secretary.longCall = jest.fn(async () => ({
            result: 200,
            response: "ok",
            require_reply: false,
            extra: { greenlight: false, timestamp: NOW, blockRef: 101 },
        }))
        manager.ourValidatorPhase = phase(1, true) as any
        const sent = manager.sendOurValidatorPhaseToSecretary(1)
        await sleep(10)
        await manager.receiveGreenLight(NOW, 1, undefined, undefined)
        await sent
        return (secretary.longCall.mock.calls[0][0] as any).params[0].params
    }

    test("carries what could not be forged of an earlier list at this height to the next secretary", async () => {
        noteOwnUntakenTxs(101, ["hash-2"])
        expect(await firstReport(memberRound())).toEqual([1, "seed", 101, ["hash-2"], NONCE])
    })

    test("carries only what we could not forge, not what members reported to us as secretary", async () => {
        noteOwnUntakenTxs(101, ["hash-2"])
        noteUntakenReport(101, MEMBER_A, ["hash-3"])
        expect(await firstReport(memberRound())).toEqual([1, "seed", 101, ["hash-2"], NONCE])
    })

    test("names nothing from another height", async () => {
        noteOwnUntakenTxs(100, ["hash-2"])
        expect(await firstReport(memberRound())).toEqual([1, "seed", 101, null, NONCE])
    })
})

describe("what a member could not forge of the secretary's list", () => {
    beforeEach(() => resetRoundTxs())

    test("is left out of the next list the secretary makes at that height", () => {
        const { manager } = secretaryRound({ [OUR_KEY]: phase(TX_SET_PHASE, false), [MEMBER_A]: phase(TX_SET_PHASE, false) })

        manager.receiveUntakenTxs(MEMBER_A, ["hash-2"])
        manager.receiveUntakenTxs(MEMBER_A, ["hash-3"])

        expect([...untakenTxs(101, 1)]).toEqual(["hash-2", "hash-3"])
        expect(untakenTxs(102, 1).size).toBe(0)
    })

    test("counts each member once: one member's reports alone do not reach two", () => {
        const { manager } = secretaryRound({ [OUR_KEY]: phase(TX_SET_PHASE, false), [MEMBER_A]: phase(TX_SET_PHASE, false) })

        manager.receiveUntakenTxs(MEMBER_A, ["hash-1", "hash-2"])
        manager.receiveUntakenTxs(MEMBER_A, ["hash-1", "hash-2"])
        manager.receiveUntakenTxs(MEMBER_A.toUpperCase().replace("0X", "0x"), ["hash-1"])
        expect(untakenTxs(101, 2).size).toBe(0)

        manager.receiveUntakenTxs(MEMBER_B, ["hash-2"])
        expect([...untakenTxs(101, 2)]).toEqual(["hash-2"])
    })

    test("counts only transactions the secretary listed", () => {
        const { manager } = secretaryRound({ [OUR_KEY]: phase(TX_SET_PHASE, false), [MEMBER_A]: phase(TX_SET_PHASE, false) })

        manager.receiveUntakenTxs(MEMBER_A, ["hash-9", "hash-1"])

        expect([...untakenTxs(101, 1)]).toEqual(["hash-1"])
    })

    test("is not read from a malformed report, nor before the secretary made its list", () => {
        const { manager } = secretaryRound({ [OUR_KEY]: phase(TX_SET_PHASE, false), [MEMBER_A]: phase(TX_SET_PHASE, false) })
        for (const report of [undefined, null, "hash-1", [1], ["hash-1", "hash-1"], Array(BLOCK_MAX_TXS + 1).fill("hash-1")]) {
            manager.receiveUntakenTxs(MEMBER_A, report)
        }
        manager.ownTxSet = null
        manager.receiveUntakenTxs(MEMBER_A, ["hash-1"])

        expect(untakenTxs(101, 1).size).toBe(0)
    })

    test("carried from an earlier attempt, is taken before the secretary lists, for what a list at this height named", () => {
        const { manager } = secretaryRound({ [OUR_KEY]: phase(1, false), [MEMBER_A]: phase(1, false) })
        manager.ownTxSet = null
        // As a member of the failed attempt, this node took its secretary's
        // list; that attempt's round has ended since
        holdRoundTxs(101, ["hash-1", "hash-2"])
        endRoundTxs(101)

        manager.receiveUntakenTxs(MEMBER_A, ["hash-2", "hash-9"], true)

        expect([...untakenTxs(101, 1)]).toEqual(["hash-2"])
    })

    test("carried, names nothing when no list at this height was made or taken here", () => {
        const { manager } = secretaryRound({ [OUR_KEY]: phase(1, false), [MEMBER_A]: phase(1, false) })
        manager.ownTxSet = null

        manager.receiveUntakenTxs(MEMBER_A, ["hash-2"], true)

        expect(untakenTxs(101, 1).size).toBe(0)
    })

    test("is not recorded by a member of the round", () => {
        const manager = memberRound()
        manager.ownTxSet = [...LIST]

        manager.receiveUntakenTxs(MEMBER_A, ["hash-1"])

        expect(untakenTxs(101, 1).size).toBe(0)
    })

    test("a member that reports its last phase without a vote is released with the others, once all reported", async () => {
        const { manager, members } = secretaryRound({
            [OUR_KEY]: phase(TX_SET_PHASE, false),
            [MEMBER_A]: phase(TX_SET_PHASE, false),
            [MEMBER_B]: phase(TX_SET_PHASE, false),
        })
        Object.assign(manager, { releasedPhase: TX_SET_PHASE })

        // MEMBER_A could not forge the list: it reports at once, and waits
        expect((await manager.receiveValidatorPhase(MEMBER_A, LAST_PHASE)).greenlight).toBe(false)
        expect((await manager.receiveValidatorPhase(MEMBER_B, LAST_PHASE)).greenlight).toBe(false)
        manager.ourValidatorPhase = phase(LAST_PHASE, true) as any
        const answer = await manager.receiveValidatorPhase(OUR_KEY, LAST_PHASE)
        await sleep(10)

        // The round ends on the last report, not on the secretary's timeout
        expect(answer.greenlight).toBe(true)
        for (const id of [OUR_KEY, MEMBER_A, MEMBER_B]) {
            expect(greenlightParams(members[id])).toEqual([101, NOW, LAST_PHASE, undefined])
        }
    })
})

describe("parseReleasedTxSet", () => {
    test("takes a list of distinct hashes, the empty list included", () => {
        expect(parseReleasedTxSet([])).toEqual([])
        expect(parseReleasedTxSet(LIST)).toEqual(LIST)
        expect(parseReleasedTxSet(LIST)).not.toBe(LIST)
    })

    test("takes a list as long as a block may be and no longer", () => {
        const full = Array.from({ length: BLOCK_MAX_TXS }, (_, i) => `hash-${i}`)
        expect(parseReleasedTxSet(full)).toHaveLength(BLOCK_MAX_TXS)
        expect(parseReleasedTxSet([...full, "one-more"])).toBeNull()
    })

    test("refuses anything else", () => {
        for (const list of [undefined, null, 5, "hash", {}, [5], [null], [""], ["x".repeat(129)], ["a", "a"]]) {
            expect(parseReleasedTxSet(list)).toBeNull()
        }
    })
})

describe("the answer to a member's phase report", () => {
    const answering = (manager: InstanceType<typeof SecretaryManager>, extra: Record<string, unknown>) => {
        const secretary = manager.shard.members[0] as unknown as Member
        secretary.longCall = jest.fn(async () => ({ result: 200, response: "ok", require_reply: false, extra }))
        return secretary
    }

    test("releases nothing and carries no list: the round's data comes with the greenlight call", async () => {
        const manager = memberRound()
        answering(manager, { greenlight: true, timestamp: NOW, blockRef: 101, txSet: ["forged"], peerlist: ["x"] })

        let settled = false
        const sent = manager.sendOurValidatorPhaseToSecretary(1).then(r => ((settled = true), r))
        await sleep(20)
        expect(settled).toBe(false)
        expect(manager.releasedTxSet).toBeNull()
        expect(manager.mergedPeerlist).toBeNull()

        await manager.receiveGreenLight(NOW, TX_SET_PHASE, undefined, LIST)
        expect(await sent).toBe(NOW)
        expect(manager.releasedTxSet).toEqual(LIST)
        expect(manager.blockTimestamp).toBe(NOW)
    })

    test("is followed by a second report when the greenlight call does not come", async () => {
        const manager = memberRound()
        const secretary = answering(manager, { greenlight: true, timestamp: NOW, blockRef: 101 })

        const sent = manager.sendOurValidatorPhaseToSecretary(1)
        await sleep(1_700)
        expect(secretary.longCall).toHaveBeenCalledTimes(2)

        await manager.receiveGreenLight(NOW, TX_SET_PHASE, undefined, LIST)
        expect(await sent).toBe(NOW)
    })
})

test("keeps one phase 4 candidate from the drawn secretary in this round", async () => {
    const active = { activationHeight: 0 }
    sharedState.forkConfig = {
        commitLock: active, committeeBinding: active, releasedTxSet: active,
        blockCaps: active, nonceIntegrity: active,
    }
    try {
        const manager = memberRound()
        const proposal = { height: 101, attempt: NOW, secretary: SECRETARY, parent: "hash-100", lock: null }
        const deliver = (candidate: unknown, timestamp = NOW) =>
            manager.receiveGreenLight(timestamp, TX_SET_PHASE, undefined, LIST, candidate)
        Object.assign(manager, { drawnSecretary: MEMBER_A })
        expect(await deliver(proposal)).toBe(false)
        Object.assign(manager, { drawnSecretary: SECRETARY })
        expect(await deliver(proposal, NOW - 1)).toBe(false)
        expect(manager.candidateForPhase(TX_SET_PHASE)).toBeUndefined()
        expect(await deliver(proposal)).toBe(true)
        expect(manager.candidateForPhase(TX_SET_PHASE)).toEqual(proposal)
        expect(await deliver({ ...proposal, lock: { hash: "different" } })).toBe(false)
        expect(manager.candidateForPhase(TX_SET_PHASE)).toBeUndefined()
        expect(manager.keepCandidate(proposal)).toBe(false)
    } finally {
        sharedState.forkConfig = {}
    }
})

test("keeps the elected secretary once it releases a candidate", async () => {
    const manager = memberRound()
    manager.keepCandidate({ secretary: SECRETARY, lock: null })
    Object.assign(manager.secretary, { connect: async () => false })
    await expect(manager.handleSecretaryGoneOffline()).rejects.toThrow("Cannot replace")
    expect(manager.candidateSecretary()?.identity).toBe(SECRETARY)
    manager.shard.secretaryKey = OUR_KEY
    expect(manager.candidateSecretary()).toBeNull()
})
