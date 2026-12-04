import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import {
    applyRoundOutcome,
    ensureWindowChecked,
    onBlockInserted,
    requestScheduleCheck,
    resetWindowCheck,
    RECHECK_INTERVAL_MS,
    type CheckPlan,
} from "src/libs/peer/routines/forkScheduleWatch"
import { getMetricsService } from "src/features/metrics/MetricsService"
import { Config } from "src/config"
import { getSharedState } from "src/utilities/sharedState"
import GCR from "src/libs/blockchain/gcr/gcr"
import {
    forkScheduleAbstainReason,
    resetForkScheduleAbstainLogThrottle,
    shouldLogForkScheduleAbstain,
} from "src/libs/consensus/v2/routines/forkScheduleAbstain"

const inWindow: CheckPlan = { due: true, inWindow: true, nearest: 1000 }
const outsideWindow: CheckPlan = { due: true, inWindow: false, nearest: 1000 }

type Gauges = Record<string, number>
let gauges: Gauges
let restoreGauge: () => void
let restoreConfig: () => void
let tick: (() => void) | null
let intervalsStarted: number[]
let intervalsCleared: number
let restoreTimers: () => void

function usePolicy(policy: "abstain" | "warn") {
    restoreConfig?.()
    const spy = spyOn(Config, "getInstance").mockReturnValue({
        core: { forkScheduleMismatchPolicy: policy },
    } as never)
    restoreConfig = () => spy.mockRestore()
}

beforeEach(() => {
    resetWindowCheck()
    getSharedState.forkScheduleAbstain = false
    getSharedState.forkScheduleAbstainReason = ""
    gauges = {}
    const spy = spyOn(getMetricsService(), "setGauge").mockImplementation(((
        name: string,
        value: number,
    ) => {
        gauges[name] = value
    }) as never)
    restoreGauge = () => spy.mockRestore()
    usePolicy("abstain")

    tick = null
    intervalsStarted = []
    intervalsCleared = 0
    const setSpy = spyOn(globalThis, "setInterval").mockImplementation(((
        fn: () => void,
        ms: number,
    ) => {
        tick = fn
        intervalsStarted.push(ms)
        return 1234
    }) as never)
    const clearSpy = spyOn(globalThis, "clearInterval").mockImplementation((() => {
        intervalsCleared++
        tick = null
    }) as never)
    restoreTimers = () => {
        setSpy.mockRestore()
        clearSpy.mockRestore()
    }
    resetForkScheduleAbstainLogThrottle()
})

afterEach(async () => {
    // Stops a recheck timer a test left running; a non-empty set would keep it.
    getSharedState.forkScheduleDifferingPeers = new Set()
    await applyRoundOutcome(0, outsideWindow, { mismatched: [], agreed: 1 })
    restoreTimers()
    restoreGauge()
    restoreConfig()
    getSharedState.forkScheduleAbstain = false
    getSharedState.forkScheduleAbstainReason = ""
    getSharedState.forkScheduleDifferingPeers = new Set()
})

describe("a peer with a different schedule", () => {
    it("makes the node abstain inside the window and names the peers and the nearest height", async () => {
        await applyRoundOutcome(960, inWindow, {
            mismatched: ["http://a:53550", "http://b:53550"],
            agreed: 0,
        })
        expect(getSharedState.forkScheduleAbstain).toBe(true)
        expect(getSharedState.forkScheduleAbstainReason).toContain("http://a:53550")
        expect(getSharedState.forkScheduleAbstainReason).toContain("http://b:53550")
        expect(getSharedState.forkScheduleAbstainReason).toContain("nearest scheduled height 1000")
        expect(getSharedState.forkScheduleAbstainReason).toContain("2 of 3 validators")
        expect(gauges.consensus_abstaining).toBe(1)
        expect(gauges.fork_schedule_mismatch).toBe(1)
    })

    it("does not make the node abstain while it is in the majority, but still raises the gauge", async () => {
        await applyRoundOutcome(960, inWindow, { mismatched: ["http://a"], agreed: 3 })
        expect(getSharedState.forkScheduleAbstain).toBe(false)
        expect(gauges.fork_schedule_mismatch).toBe(1)
        expect(gauges.consensus_abstaining).toBeUndefined()
    })

    it("makes the node abstain when three validators differ and one agrees", async () => {
        await applyRoundOutcome(960, inWindow, {
            mismatched: ["http://a", "http://b", "http://c"],
            agreed: 1,
        })
        expect(getSharedState.forkScheduleAbstain).toBe(true)
    })

    it("does not abstain when two of five differ: the two that agree and this node outnumber them", async () => {
        // No staked set, so the total is the answers plus this node: 2 of 5.
        await applyRoundOutcome(960, inWindow, { mismatched: ["http://a", "http://b"], agreed: 2 })
        expect(getSharedState.forkScheduleAbstain).toBe(false)
    })

    it("only raises the mismatch gauge outside the window", async () => {
        await applyRoundOutcome(300, outsideWindow, { mismatched: ["http://a"], agreed: 0 })
        expect(getSharedState.forkScheduleAbstain).toBe(false)
        expect(gauges.fork_schedule_mismatch).toBe(1)
        expect(gauges.consensus_abstaining).toBeUndefined()
    })

    it("never makes the node abstain under the warn policy", async () => {
        usePolicy("warn")
        await applyRoundOutcome(960, inWindow, { mismatched: ["http://a"], agreed: 3 })
        expect(getSharedState.forkScheduleAbstain).toBe(false)
        expect(gauges.fork_schedule_mismatch).toBe(1)
        expect(gauges.consensus_abstaining).toBeUndefined()
    })
})

describe("counting against the whole staked validator set", () => {
    const past: CheckPlan = { due: true, inWindow: false, nearest: null }
    // Four staked validators, this node among them.
    const FOUR = ["0xself", "0xliar", "0xh1", "0xh2"]

    it("does not abstain when one validator answers with a different treasury and the two honest ones time out", async () => {
        await applyRoundOutcome(5000, past, {
            mismatched: ["http://liar"],
            mismatchedIdentities: ["0xliar"],
            treasuryMismatched: ["http://liar"],
            agreed: 0,
            agreedIdentities: [],
            validatorIdentities: FOUR,
        })
        expect(getSharedState.forkScheduleAbstain).toBe(false)
        expect(gauges.fork_schedule_mismatch).toBe(1)
        // Nor is the one that answered left out on its word alone.
        expect(getSharedState.forkScheduleDifferingPeers.size).toBe(0)
    })

    it("on a 2-2 split both pairs abstain and leave nobody out, so the chain halts until a schedule is fixed", async () => {
        // Seen from either pair: the other two differ, the partner agrees.
        // Not abstaining here used to let a quorum of 3 mix both pairs, and a
        // block hash that does not cover every fork's applied state let them
        // accept the same block with different state.
        await applyRoundOutcome(960, inWindow, {
            mismatched: ["http://c", "http://d"],
            mismatchedIdentities: ["0xc", "0xd"],
            agreed: 1,
            agreedIdentities: ["0xb"],
            validatorIdentities: ["0xa", "0xb", "0xc", "0xd"],
        })
        expect(getSharedState.forkScheduleAbstain).toBe(true)
        expect(getSharedState.forkScheduleAbstainReason).toContain("2 of 4 validators")
        expect(getSharedState.forkScheduleDifferingPeers.size).toBe(0)
    })

    it("abstains once three of four validators answer with a different schedule", async () => {
        await applyRoundOutcome(960, inWindow, {
            mismatched: ["http://h1", "http://h2", "http://liar"],
            agreed: 0,
            validatorIdentities: FOUR,
        })
        expect(getSharedState.forkScheduleAbstain).toBe(true)
        expect(getSharedState.forkScheduleAbstainReason).toContain("3 of 4 validators")
    })

    it("keeps abstaining while the agreeing validators do not answer", async () => {
        await applyRoundOutcome(960, inWindow, {
            mismatched: ["http://h1", "http://h2", "http://liar"],
            agreed: 0,
            validatorIdentities: FOUR,
        })
        await applyRoundOutcome(1100, past, {
            mismatched: ["http://h1"],
            agreed: 0,
            validatorIdentities: FOUR,
        })
        expect(getSharedState.forkScheduleAbstain).toBe(true)
    })

    it("does not abstain end to end when the honest validators time out", async () => {
        const PeerManager = (await import("src/libs/peer/PeerManager")).default
        const agreement = await import("src/libs/peer/routines/forkScheduleAgreement")
        const TREASURY = "0x" + "7e".repeat(32)
        const OTHER = "0x" + "11".repeat(32)
        const saved = { forkConfig: getSharedState.forkConfig, chainId: getSharedState.chainId }
        getSharedState.forkConfig = {
            gasFeeSeparation: { activationHeight: 0, treasuryAddress: TREASURY },
        } as never
        getSharedState.chainId = 7
        const theirConfig = { gasFeeSeparation: { activationHeight: 0, treasuryAddress: OTHER } }
        const silent = (identity: string) => ({
            identity,
            connection: { string: "http://" + identity },
            call: () => new Promise(() => {}),
        })
        const peers = [
            {
                identity: "0xliar",
                connection: { string: "http://0xliar" },
                call: async () => ({
                    result: 200,
                    response: {
                        chainId: 7,
                        forks: { gasFeeSeparation: { activationHeight: 0, treasuryAddress: OTHER } },
                        forkScheduleDigest: agreement.forkScheduleDigest(theirConfig as never, 7),
                    },
                }),
            },
            silent("0xh1"),
            silent("0xh2"),
        ]
        const getPeers = spyOn(PeerManager, "getInstance").mockReturnValue({
            getPeers: () => peers,
        } as never)
        const validators = spyOn(GCR, "getGCRValidatorsAtBlockOrThrow").mockResolvedValue(
            FOUR.map(address => ({ address })) as never,
        )
        try {
            await onBlockInserted(5000)
            expect(gauges.fork_schedule_mismatch).toBe(1)
            expect(getSharedState.forkScheduleAbstain).toBe(false)
        } finally {
            getPeers.mockRestore()
            validators.mockRestore()
            getSharedState.forkConfig = saved.forkConfig
            getSharedState.chainId = saved.chainId
        }
    }, 30000)
})

describe("an even split on a fork that is already active", () => {
    // Past every scheduled height: only the active-fork difference makes the
    // mismatch urgent, as with storageFeeSettlement active on two of four
    // validators and unscheduled on the other two.
    const past: CheckPlan = { due: true, inWindow: false, nearest: null }
    const FOUR = ["0xa", "0xb", "0xc", "0xd"]
    // Seen from a: c and d differ, b agrees.
    const fromA = {
        mismatched: ["http://c", "http://d"],
        mismatchedIdentities: ["0xc", "0xd"],
        activeForkMismatched: ["http://c", "http://d"],
        agreed: 1,
        agreedIdentities: ["0xb"],
        validatorIdentities: FOUR,
    }
    // Seen from c: a and b differ, d agrees.
    const fromC = {
        mismatched: ["http://a", "http://b"],
        mismatchedIdentities: ["0xa", "0xb"],
        activeForkMismatched: ["http://a", "http://b"],
        agreed: 1,
        agreedIdentities: ["0xd"],
        validatorIdentities: FOUR,
    }

    it("makes a node on the side that applies the fork abstain", async () => {
        await applyRoundOutcome(137, past, fromA)
        expect(getSharedState.forkScheduleAbstain).toBe(true)
        expect(getSharedState.forkScheduleAbstainReason).toContain("2 of 4 validators")
        expect(getSharedState.forkScheduleAbstainReason).toContain("an active fork differs from http://c, http://d")
        expect(gauges.consensus_abstaining).toBe(1)
        expect(getSharedState.forkScheduleDifferingPeers.size).toBe(0)
    })

    it("makes a node on the side that does not apply the fork abstain", async () => {
        await applyRoundOutcome(137, past, fromC)
        expect(getSharedState.forkScheduleAbstain).toBe(true)
        expect(getSharedState.forkScheduleAbstainReason).toContain("2 of 4 validators")
        expect(gauges.consensus_abstaining).toBe(1)
        expect(getSharedState.forkScheduleDifferingPeers.size).toBe(0)
    })

    it("keeps abstaining while the tie persists", async () => {
        await applyRoundOutcome(137, past, fromA)
        await applyRoundOutcome(140, past, fromA)
        expect(getSharedState.forkScheduleAbstain).toBe(true)
        // A recheck where the partner is too slow to answer does not let it back in.
        await applyRoundOutcome(150, past, { ...fromA, agreed: 0, agreedIdentities: [] })
        expect(getSharedState.forkScheduleAbstain).toBe(true)
        expect(gauges.consensus_abstaining).toBe(1)
    })

    it("resumes once every validator agrees", async () => {
        await applyRoundOutcome(137, past, fromA)
        expect(getSharedState.forkScheduleAbstain).toBe(true)
        await applyRoundOutcome(160, past, {
            mismatched: [],
            mismatchedIdentities: [],
            agreed: 3,
            agreedIdentities: ["0xb", "0xc", "0xd"],
            validatorIdentities: FOUR,
        })
        expect(getSharedState.forkScheduleAbstain).toBe(false)
        expect(getSharedState.forkScheduleAbstainReason).toBe("")
        expect(gauges.consensus_abstaining).toBe(0)
    })

    it("does not make the three abstain over one differing validator, and leaves it out", async () => {
        await applyRoundOutcome(137, past, {
            mismatched: ["http://d"],
            mismatchedIdentities: ["0xd"],
            activeForkMismatched: ["http://d"],
            agreed: 2,
            agreedIdentities: ["0xb", "0xc"],
            validatorIdentities: FOUR,
        })
        expect(getSharedState.forkScheduleAbstain).toBe(false)
        expect([...getSharedState.forkScheduleDifferingPeers]).toEqual(["0xd"])
    })

    it("does not abstain over one differing answer while two honest validators are silent", async () => {
        await applyRoundOutcome(137, past, {
            mismatched: ["http://d"],
            mismatchedIdentities: ["0xd"],
            activeForkMismatched: ["http://d"],
            agreed: 0,
            agreedIdentities: [],
            validatorIdentities: FOUR,
        })
        expect(getSharedState.forkScheduleAbstain).toBe(false)
        expect(gauges.consensus_abstaining).toBeUndefined()
        expect(getSharedState.forkScheduleDifferingPeers.size).toBe(0)
    })

    it("never abstains under the warn policy", async () => {
        usePolicy("warn")
        await applyRoundOutcome(137, past, fromA)
        expect(getSharedState.forkScheduleAbstain).toBe(false)
        expect(gauges.fork_schedule_mismatch).toBe(1)
        expect(gauges.consensus_abstaining).toBeUndefined()
    })
})

describe("a validator with a different gasFeeSeparation treasury", () => {
    const past: CheckPlan = { due: true, inWindow: false, nearest: null }

    it("makes the node abstain outside the window when most validators credit fees elsewhere", async () => {
        await applyRoundOutcome(300, past, {
            mismatched: ["http://a", "http://b"],
            treasuryMismatched: ["http://a", "http://b"],
            agreed: 0,
        })
        expect(getSharedState.forkScheduleAbstain).toBe(true)
        expect(getSharedState.forkScheduleAbstainReason).toContain(
            "gasFeeSeparation treasury differs from http://a, http://b",
        )
        expect(gauges.consensus_abstaining).toBe(1)
    })

    it("leaves a minority out of the shard outside the window, as inside it", async () => {
        await applyRoundOutcome(300, outsideWindow, {
            mismatched: ["http://d"],
            mismatchedIdentities: ["0xDD"],
            treasuryMismatched: ["http://d"],
            agreed: 2,
        })
        expect([...getSharedState.forkScheduleDifferingPeers]).toEqual(["0xdd"])
        expect(getSharedState.forkScheduleAbstain).toBe(false)
        expect(intervalsStarted).toEqual([RECHECK_INTERVAL_MS])
    })

    it("does not count as the window being checked for the nearest height", async () => {
        await applyRoundOutcome(300, outsideWindow, {
            mismatched: ["http://d"],
            mismatchedIdentities: ["0xDD"],
            treasuryMismatched: ["http://d"],
            agreed: 2,
        })
        // ensureWindowChecked must still run a round once the tip enters the window
        const PeerManager = (await import("src/libs/peer/PeerManager")).default
        let asked = 0
        const getPeers = spyOn(PeerManager, "getInstance").mockReturnValue({
            getPeers: () => {
                asked++
                return []
            },
        } as never)
        const saved = getSharedState.forkConfig
        getSharedState.forkConfig = { signatureDomain: { activationHeight: 1000 } } as never
        const validators = spyOn(GCR, "getGCRValidatorsAtBlockOrThrow").mockResolvedValue([] as never)
        try {
            await ensureWindowChecked(960)
            expect(asked).toBe(1)
        } finally {
            getPeers.mockRestore()
            validators.mockRestore()
            getSharedState.forkConfig = saved
        }
    })
})

describe("once the schedules agree again", () => {
    it("a clean round clears the flag and both gauges", async () => {
        await applyRoundOutcome(960, inWindow, { mismatched: ["http://a", "http://b"], agreed: 0 })
        expect(getSharedState.forkScheduleAbstain).toBe(true)

        await applyRoundOutcome(970, inWindow, { mismatched: [], agreed: 3 })
        expect(getSharedState.forkScheduleAbstain).toBe(false)
        expect(getSharedState.forkScheduleAbstainReason).toBe("")
        expect(gauges.consensus_abstaining).toBe(0)
        expect(gauges.fork_schedule_mismatch).toBe(0)
    })

    it("a clean round outside the window clears it too, as after the fork activated", async () => {
        await applyRoundOutcome(960, inWindow, { mismatched: ["http://a", "http://b"], agreed: 0 })
        await applyRoundOutcome(1100, { due: true, inWindow: false, nearest: null }, {
            mismatched: [],
            agreed: 1,
        })
        expect(getSharedState.forkScheduleAbstain).toBe(false)
    })

    it("a round where only a minority differs clears it, as the node is no longer the odd one out", async () => {
        await applyRoundOutcome(960, inWindow, { mismatched: ["http://a", "http://b"], agreed: 0 })
        expect(getSharedState.forkScheduleAbstain).toBe(true)
        await applyRoundOutcome(970, inWindow, { mismatched: ["http://a"], agreed: 3 })
        expect(getSharedState.forkScheduleAbstain).toBe(false)
        expect(gauges.consensus_abstaining).toBe(0)
        expect(gauges.fork_schedule_mismatch).toBe(1)
    })

    it("past the window a minority that still differs clears it, a majority keeps it, and neither sets it", async () => {
        const past: CheckPlan = { due: true, inWindow: false, nearest: null }
        await applyRoundOutcome(1100, past, { mismatched: ["http://a", "http://b"], agreed: 1 })
        expect(getSharedState.forkScheduleAbstain).toBe(false)

        await applyRoundOutcome(960, inWindow, { mismatched: ["http://a", "http://b"], agreed: 0 })
        await applyRoundOutcome(1100, past, { mismatched: ["http://a", "http://b"], agreed: 1 })
        expect(getSharedState.forkScheduleAbstain).toBe(true)
        await applyRoundOutcome(1200, past, { mismatched: ["http://a"], agreed: 2 })
        expect(getSharedState.forkScheduleAbstain).toBe(false)
    })

    it("a round that reached no peer changes nothing", async () => {
        await applyRoundOutcome(960, inWindow, { mismatched: ["http://a", "http://b"], agreed: 0 })
        await applyRoundOutcome(970, inWindow, { mismatched: [], agreed: 0 })
        expect(getSharedState.forkScheduleAbstain).toBe(true)
        expect(gauges.consensus_abstaining).toBe(1)
    })

    it("a mismatch outside the window does not clear a flag raised inside it", async () => {
        await applyRoundOutcome(960, inWindow, { mismatched: ["http://a", "http://b"], agreed: 0 })
        await applyRoundOutcome(1100, { due: true, inWindow: false, nearest: null }, {
            mismatched: ["http://a"],
            agreed: 0,
        })
        expect(getSharedState.forkScheduleAbstain).toBe(true)
    })
})

describe("leaving a differing validator out of the shard", () => {
    const odd = { mismatched: ["http://d"], mismatchedIdentities: ["0xDD"], agreed: 2 }

    it("leaves it out while this node is in the majority inside the window, and rechecks every 30 seconds", async () => {
        await applyRoundOutcome(960, inWindow, odd)
        expect([...getSharedState.forkScheduleDifferingPeers]).toEqual(["0xdd"])
        expect(getSharedState.forkScheduleAbstain).toBe(false)
        expect(intervalsStarted).toEqual([RECHECK_INTERVAL_MS])
    })

    it("takes it back and stops the timer once its schedule agrees", async () => {
        await applyRoundOutcome(960, inWindow, odd)
        await applyRoundOutcome(970, inWindow, { mismatched: [], mismatchedIdentities: [], agreed: 3, agreedIdentities: ["0xa", "0xb", "0xDD"] })
        expect(getSharedState.forkScheduleDifferingPeers.size).toBe(0)
        expect(intervalsCleared).toBe(1)
    })

    it("does not start leaving anyone out outside the window", async () => {
        await applyRoundOutcome(300, outsideWindow, odd)
        expect(getSharedState.forkScheduleDifferingPeers.size).toBe(0)
    })

    it("keeps it out past the window while it still differs, as it still abstains", async () => {
        const past: CheckPlan = { due: true, inWindow: false, nearest: null }
        await applyRoundOutcome(960, inWindow, odd)
        await applyRoundOutcome(1100, past, odd)
        expect([...getSharedState.forkScheduleDifferingPeers]).toEqual(["0xdd"])
        await applyRoundOutcome(1110, past, { mismatched: [], mismatchedIdentities: [], agreed: 3, agreedIdentities: ["0xa", "0xb", "0xdd"] })
        expect(getSharedState.forkScheduleDifferingPeers.size).toBe(0)
    })

    it("leaves nobody out under the warn policy", async () => {
        usePolicy("warn")
        await applyRoundOutcome(960, inWindow, odd)
        expect(getSharedState.forkScheduleDifferingPeers.size).toBe(0)
    })

    it("leaves nobody out while this node is the one that abstains", async () => {
        await applyRoundOutcome(960, inWindow, { mismatched: ["http://a", "http://b"], mismatchedIdentities: ["0xa", "0xb"], agreed: 0 })
        expect(getSharedState.forkScheduleAbstain).toBe(true)
        expect(getSharedState.forkScheduleDifferingPeers.size).toBe(0)
    })

    it("keeps it out and keeps rechecking when it does not answer while the others agree", async () => {
        await applyRoundOutcome(960, inWindow, odd)
        await applyRoundOutcome(970, inWindow, { mismatched: [], mismatchedIdentities: [], agreed: 2, agreedIdentities: ["0xa", "0xb"] })
        expect([...getSharedState.forkScheduleDifferingPeers]).toEqual(["0xdd"])
        expect(intervalsCleared).toBe(0)
    })

    it("keeps one that did not answer while adding another that differs", async () => {
        await applyRoundOutcome(960, inWindow, odd)
        await applyRoundOutcome(970, inWindow, { mismatched: ["http://e"], mismatchedIdentities: ["0xEE"], agreed: 2, agreedIdentities: ["0xa", "0xb"] })
        expect([...getSharedState.forkScheduleDifferingPeers].sort()).toEqual(["0xdd", "0xee"])
    })

    it("drops it once it leaves the validator set", async () => {
        await applyRoundOutcome(960, inWindow, odd)
        await applyRoundOutcome(970, inWindow, {
            mismatched: [],
            mismatchedIdentities: [],
            agreed: 2,
            agreedIdentities: ["0xa", "0xb"],
            validatorIdentities: ["0xa", "0xb"],
        })
        expect(getSharedState.forkScheduleDifferingPeers.size).toBe(0)
        expect(intervalsCleared).toBe(1)
    })

    it("keeps it out past the window on a round where only it answered", async () => {
        const past: CheckPlan = { due: true, inWindow: false, nearest: null }
        await applyRoundOutcome(960, inWindow, odd)
        await applyRoundOutcome(1100, past, { mismatched: ["http://d"], mismatchedIdentities: ["0xDD"], agreed: 0 })
        expect([...getSharedState.forkScheduleDifferingPeers]).toEqual(["0xdd"])
        expect(getSharedState.forkScheduleAbstain).toBe(false)
        expect(intervalsCleared).toBe(0)
    })

    it("adds nobody on a round where the differing side outnumbers the answers that agreed", async () => {
        const past: CheckPlan = { due: true, inWindow: false, nearest: null }
        await applyRoundOutcome(960, inWindow, odd)
        await applyRoundOutcome(1100, past, { mismatched: ["http://d", "http://e"], mismatchedIdentities: ["0xDD", "0xEE"], agreed: 1 })
        expect([...getSharedState.forkScheduleDifferingPeers]).toEqual(["0xdd"])
    })

    it("empties the set and keeps abstaining once this node is the one that differs", async () => {
        await applyRoundOutcome(960, inWindow, odd)
        await applyRoundOutcome(970, inWindow, { mismatched: ["http://a", "http://b"], mismatchedIdentities: ["0xa", "0xb"], agreed: 0 })
        expect(getSharedState.forkScheduleAbstain).toBe(true)
        expect(getSharedState.forkScheduleDifferingPeers.size).toBe(0)
        const past: CheckPlan = { due: true, inWindow: false, nearest: null }
        await applyRoundOutcome(1100, past, { mismatched: ["http://a", "http://b"], mismatchedIdentities: ["0xa", "0xb"], agreed: 1 })
        expect(getSharedState.forkScheduleAbstain).toBe(true)
        expect(getSharedState.forkScheduleDifferingPeers.size).toBe(0)
        expect(intervalsCleared).toBe(0)
    })

    it("leaves out the minority still differing when this node resumes past the window", async () => {
        const past: CheckPlan = { due: true, inWindow: false, nearest: null }
        await applyRoundOutcome(960, inWindow, { mismatched: ["http://a", "http://b"], mismatchedIdentities: ["0xa", "0xb"], agreed: 0 })
        expect(getSharedState.forkScheduleAbstain).toBe(true)
        await applyRoundOutcome(1100, past, { mismatched: ["http://b"], mismatchedIdentities: ["0xB"], agreed: 2, agreedIdentities: ["0xa", "0xc"] })
        expect(getSharedState.forkScheduleAbstain).toBe(false)
        expect([...getSharedState.forkScheduleDifferingPeers]).toEqual(["0xb"])
        expect(intervalsCleared).toBe(0)
    })

    it("keeps the set on a round that reached nobody", async () => {
        await applyRoundOutcome(960, inWindow, odd)
        await applyRoundOutcome(970, inWindow, { mismatched: [], mismatchedIdentities: [], agreed: 0 })
        expect([...getSharedState.forkScheduleDifferingPeers]).toEqual(["0xdd"])
    })
})

describe("the consensus routine's abstain check", () => {
    it("lets the node take part while the flag is down", () => {
        expect(forkScheduleAbstainReason()).toBeNull()
    })

    it("returns the reason while the flag is up", () => {
        getSharedState.forkScheduleAbstain = true
        getSharedState.forkScheduleAbstainReason = "fork schedule differs from http://a"
        expect(forkScheduleAbstainReason()).toBe("fork schedule differs from http://a")
    })

    it("still gives a reason when the text was never set", () => {
        getSharedState.forkScheduleAbstain = true
        expect(forkScheduleAbstainReason()).toContain("fork schedule")
    })
})

describe("the abstain log line", () => {
    it("is written at most once a minute", () => {
        expect(shouldLogForkScheduleAbstain(1_000)).toBe(true)
        expect(shouldLogForkScheduleAbstain(30_000)).toBe(false)
        expect(shouldLogForkScheduleAbstain(60_999)).toBe(false)
        expect(shouldLogForkScheduleAbstain(61_000)).toBe(true)
    })
})

describe("the recheck timer while abstaining", () => {
    const schedule = { signatureDomain: { activationHeight: 1000 } }

    async function withPeers<T>(
        peerCall: () => Promise<unknown>,
        body: () => Promise<T>,
    ): Promise<T> {
        const PeerManager = (await import("src/libs/peer/PeerManager")).default
        const saved = {
            forkConfig: getSharedState.forkConfig,
            chainId: getSharedState.chainId,
            last: getSharedState.lastBlockNumber,
        }
        getSharedState.forkConfig = schedule as never
        getSharedState.chainId = 1
        getSharedState.lastBlockNumber = 955
        const peers = spyOn(PeerManager, "getInstance").mockReturnValue({
            getPeers: () => [
                { identity: "peer", connection: { string: "http://peer" }, call: peerCall },
            ],
        } as never)
        const validators = spyOn(GCR, "getGCRValidatorsAtBlockOrThrow").mockResolvedValue([
            { address: "peer" },
        ] as never)
        try {
            return await body()
        } finally {
            peers.mockRestore()
            validators.mockRestore()
            getSharedState.forkConfig = saved.forkConfig
            getSharedState.chainId = saved.chainId
            getSharedState.lastBlockNumber = saved.last
        }
    }

    it("starts once, every 30 seconds, when the flag is raised, and stops when it clears", async () => {
        await applyRoundOutcome(960, inWindow, { mismatched: ["http://a", "http://b"], agreed: 0 })
        await applyRoundOutcome(970, inWindow, { mismatched: ["http://a", "http://b"], agreed: 0 })
        expect(intervalsStarted).toEqual([RECHECK_INTERVAL_MS])
        expect(RECHECK_INTERVAL_MS).toBe(30_000)
        expect(intervalsCleared).toBe(0)

        await applyRoundOutcome(980, inWindow, { mismatched: [], agreed: 1 })
        expect(intervalsCleared).toBe(1)
    })

    it("does not start when the node does not abstain", async () => {
        await applyRoundOutcome(960, inWindow, { mismatched: ["http://a"], agreed: 2 })
        expect(intervalsStarted).toEqual([])
    })

    it("lets the flag clear on a tick with no new block once the peers agree", async () => {
        const ours = (await import("src/libs/peer/routines/forkScheduleAgreement")).localScheduleView(
            schedule as never,
            1,
        )
        let theirDigest = "b".repeat(64)
        const answer = async () => ({
            result: 200,
            response: {
                chainId: 1,
                forks: { signatureDomain: { activationHeight: 1000 } },
                forkScheduleDigest: theirDigest,
            },
        })
        await withPeers(answer, async () => {
            await applyRoundOutcome(950, inWindow, { mismatched: ["http://peer"], agreed: 0, validatorIdentities: ["peer"] })
            expect(getSharedState.forkScheduleAbstain).toBe(true)
            const fire = tick!
            expect(typeof fire).toBe("function")

            fire()
            await new Promise(r => setTimeout(r, 200))
            expect(getSharedState.forkScheduleAbstain).toBe(true)

            theirDigest = ours.digest as string
            fire()
            await waitFor(() => !getSharedState.forkScheduleAbstain)
            expect(intervalsCleared).toBeGreaterThan(0)
            expect(gauges.consensus_abstaining).toBe(0)
        })
    }, 30000)

    it("takes a left-out validator back when it answers with our schedule", async () => {
        const ours = (await import("src/libs/peer/routines/forkScheduleAgreement")).localScheduleView(
            schedule as never,
            1,
        )
        const answer = async () => ({
            result: 200,
            response: {
                chainId: 1,
                forks: { signatureDomain: { activationHeight: 1000 } },
                forkScheduleDigest: ours.digest,
            },
        })
        await withPeers(answer, async () => {
            getSharedState.forkScheduleDifferingPeers = new Set(["peer"])
            await onBlockInserted(950)
            expect(getSharedState.forkScheduleDifferingPeers.size).toBe(0)
        })
    }, 30000)

    it("skips a tick while a round is still running and never throws", async () => {
        const releases: Array<() => void> = []
        let asked = 0
        const hang = () => {
            asked++
            return new Promise(resolve => releases.push(() => resolve({ result: 503 })))
        }
        await withPeers(hang, async () => {
            await applyRoundOutcome(950, inWindow, { mismatched: ["http://peer"], agreed: 0, validatorIdentities: ["peer"] })
            const fire = tick!
            const first = onBlockInserted(950)
            await waitFor(() => asked === 1)
            expect(() => fire()).not.toThrow()
            await new Promise(r => setTimeout(r, 100))
            expect(asked).toBe(1)
            releases.shift()!()
            await first
        })
    }, 30000)

    it("swallows a failing comparison", async () => {
        const PeerManager = (await import("src/libs/peer/PeerManager")).default
        await applyRoundOutcome(950, inWindow, { mismatched: ["http://peer"], agreed: 0, validatorIdentities: ["peer"] })
        const fire = tick!
        const peers = spyOn(PeerManager, "getInstance").mockImplementation((() => {
            throw new Error("peer manager down")
        }) as never)
        try {
            expect(() => fire()).not.toThrow()
            await new Promise(r => setTimeout(r, 100))
            expect(getSharedState.forkScheduleAbstain).toBe(true)
        } finally {
            peers.mockRestore()
        }
    })
})

describe("the watch end to end", () => {
    it("raises the flag on a differing peer inside the window and drops it when the peer agrees", async () => {
        const PeerManager = (await import("src/libs/peer/PeerManager")).default
        const agreement = await import("src/libs/peer/routines/forkScheduleAgreement")
        const saved = {
            forkConfig: getSharedState.forkConfig,
            chainId: getSharedState.chainId,
        }
        getSharedState.forkConfig = {
            signatureDomain: { activationHeight: 1000 },
        } as never
        getSharedState.chainId = 1
        const ours = agreement.localScheduleView(getSharedState.forkConfig as never, 1)

        let theirDigest = "a".repeat(64)
        const peer = {
            identity: "peer",
            connection: { string: "http://peer:53550" },
            call: async () => ({
                result: 200,
                response: {
                    chainId: 1,
                    forks: { signatureDomain: { activationHeight: 1000 } },
                    forkScheduleDigest: theirDigest,
                },
            }),
        }
        const getPeers = spyOn(PeerManager, "getInstance").mockReturnValue({
            getPeers: () => [peer],
        } as never)
        const validators = spyOn(GCR, "getGCRValidatorsAtBlockOrThrow").mockResolvedValue([
            { address: "peer" },
        ] as never)

        try {
            await onBlockInserted(950)
            expect(getSharedState.forkScheduleAbstain).toBe(true)
            expect(getSharedState.forkScheduleAbstainReason).toContain("http://peer:53550")

            theirDigest = ours.digest as string
            await onBlockInserted(960)
            expect(getSharedState.forkScheduleAbstain).toBe(false)
            expect(gauges.consensus_abstaining).toBe(0)
        } finally {
            getPeers.mockRestore()
            validators.mockRestore()
            getSharedState.forkConfig = saved.forkConfig
            getSharedState.chainId = saved.chainId
        }
    }, 30000)

    it("ignores a peer that is not a staked validator, however many of them differ", async () => {
        const PeerManager = (await import("src/libs/peer/PeerManager")).default
        const saved = {
            forkConfig: getSharedState.forkConfig,
            chainId: getSharedState.chainId,
        }
        getSharedState.forkConfig = {
            signatureDomain: { activationHeight: 1000 },
        } as never
        getSharedState.chainId = 1
        const ours = (await import("src/libs/peer/routines/forkScheduleAgreement")).localScheduleView(
            getSharedState.forkConfig as never,
            1,
        )
        const answering = (digest: string) => async () => ({
            result: 200,
            response: {
                chainId: 1,
                forks: { signatureDomain: { activationHeight: 1000 } },
                forkScheduleDigest: digest,
            },
        })
        const mk = (identity: string, digest: string) => ({
            identity,
            connection: { string: "http://" + identity },
            call: answering(digest),
        })
        const peers = [
            mk("validator", ours.digest as string),
            mk("outsider1", "c".repeat(64)),
            mk("outsider2", "c".repeat(64)),
            mk("outsider3", "c".repeat(64)),
        ]
        const getPeers = spyOn(PeerManager, "getInstance").mockReturnValue({
            getPeers: () => peers,
        } as never)
        const validators = spyOn(GCR, "getGCRValidatorsAtBlockOrThrow").mockResolvedValue([
            { address: "Validator" },
        ] as never)
        try {
            await onBlockInserted(950)
            expect(getSharedState.forkScheduleAbstain).toBe(false)
            expect(gauges.fork_schedule_mismatch).toBe(0)
        } finally {
            getPeers.mockRestore()
            validators.mockRestore()
            getSharedState.forkConfig = saved.forkConfig
            getSharedState.chainId = saved.chainId
        }
    }, 30000)

    it("counts each staked identity once, whatever letter case its peer entries use", async () => {
        const PeerManager = (await import("src/libs/peer/PeerManager")).default
        const saved = {
            forkConfig: getSharedState.forkConfig,
            chainId: getSharedState.chainId,
        }
        getSharedState.forkConfig = {
            signatureDomain: { activationHeight: 1000 },
        } as never
        getSharedState.chainId = 1
        const ours = (await import("src/libs/peer/routines/forkScheduleAgreement")).localScheduleView(
            getSharedState.forkConfig as never,
            1,
        )
        const answering = (digest: string) => async () => ({
            result: 200,
            response: {
                chainId: 1,
                forks: { signatureDomain: { activationHeight: 1000 } },
                forkScheduleDigest: digest,
            },
        })
        const mk = (identity: string, port: number, digest: string) => ({
            identity,
            connection: { string: `http://203.0.113.5:${port}` },
            call: answering(digest),
        })
        const A = "0x" + "a1".repeat(32)
        const B = "0x" + "b2".repeat(32)
        const K = "0x" + "4d".repeat(32)
        const SELF = "0x" + "5e".repeat(32)
        const peers = [
            mk(A, 53550, ours.digest as string),
            mk(B, 53560, ours.digest as string),
            mk(K, 53570, "c".repeat(64)),
            mk("0x" + "4D".repeat(32), 53571, "c".repeat(64)),
            mk("0x" + "4D".repeat(16) + "4d".repeat(16), 53572, "c".repeat(64)),
        ]
        const getPeers = spyOn(PeerManager, "getInstance").mockReturnValue({
            getPeers: () => peers,
        } as never)
        const validators = spyOn(GCR, "getGCRValidatorsAtBlockOrThrow").mockResolvedValue(
            [A, B, K, SELF].map(address => ({ address })) as never,
        )
        try {
            await onBlockInserted(950)
            expect(getSharedState.forkScheduleAbstain).toBe(false)
            expect(gauges.fork_schedule_mismatch).toBe(1)
            expect([...getSharedState.forkScheduleDifferingPeers]).toEqual([K])
        } finally {
            getPeers.mockRestore()
            validators.mockRestore()
            getSharedState.forkConfig = saved.forkConfig
            getSharedState.chainId = saved.chainId
        }
    }, 30000)
})

describe("a treasury mismatch end to end", () => {
    const TREASURY = "0x" + "7e".repeat(32)
    const OTHER = "0x" + "11".repeat(32)

    async function withPeer(
        theirTreasury: string,
        run: () => Promise<void>,
        height = 0,
        readValidators: () => Promise<unknown[]> = async () => [{ address: "peer" }],
    ) {
        const PeerManager = (await import("src/libs/peer/PeerManager")).default
        const agreement = await import("src/libs/peer/routines/forkScheduleAgreement")
        const saved = { forkConfig: getSharedState.forkConfig, chainId: getSharedState.chainId }
        getSharedState.forkConfig = {
            gasFeeSeparation: { activationHeight: height, treasuryAddress: TREASURY },
        } as never
        getSharedState.chainId = 7
        const theirConfig = { gasFeeSeparation: { activationHeight: height, treasuryAddress: theirTreasury } }
        const peer = {
            identity: "peer",
            connection: { string: "http://peer:53550" },
            call: async () => ({
                result: 200,
                response: {
                    chainId: 7,
                    forks: { gasFeeSeparation: { activationHeight: height, treasuryAddress: theirTreasury } },
                    forkScheduleDigest: agreement.forkScheduleDigest(theirConfig as never, 7),
                },
            }),
        }
        const getPeers = spyOn(PeerManager, "getInstance").mockReturnValue({
            getPeers: () => [peer],
        } as never)
        const validators = spyOn(GCR, "getGCRValidatorsAtBlockOrThrow").mockImplementation(
            readValidators as never,
        )
        try {
            await run()
        } finally {
            getPeers.mockRestore()
            validators.mockRestore()
            getSharedState.forkConfig = saved.forkConfig
            getSharedState.chainId = saved.chainId
        }
    }

    it("logs an error and abstains far from any scheduled height", async () => {
        const log = (await import("src/utilities/logger")).default
        const error = spyOn(log, "error")
        try {
            await withPeer(OTHER, async () => {
                await onBlockInserted(5000)
                expect(getSharedState.forkScheduleAbstain).toBe(true)
                expect(getSharedState.forkScheduleAbstainReason).toContain("gasFeeSeparation treasury differs")
                const lines = error.mock.calls.map(c => String(c[0])).join("\n")
                expect(lines).toContain("[FORK SCHEDULE] MISMATCH with http://peer:53550 at block 5000")
                expect(lines).toContain(`gasFeeSeparation.treasuryAddress: ours ${TREASURY}, theirs ${OTHER}`)
            })
        } finally {
            error.mockRestore()
        }
    }, 30000)

    it("waits for the window when the fork with the different treasury is still ahead of the tip", async () => {
        await withPeer(
            OTHER,
            async () => {
                await onBlockInserted(300)
                expect(getSharedState.forkScheduleAbstain).toBe(false)
                expect(gauges.fork_schedule_mismatch).toBe(1)
                await onBlockInserted(960)
                expect(getSharedState.forkScheduleAbstain).toBe(true)
                expect(getSharedState.forkScheduleAbstainReason).not.toContain("treasury differs")
            },
            1000,
        )
    }, 30000)

    it("skips the round when the validator set cannot be read, so a connected non-validator cannot sway it", async () => {
        // The lenient read answers a failed query with no validators at all.
        const lenient = spyOn(GCR, "getGCRValidatorsAtBlock").mockResolvedValue([] as never)
        try {
            await withPeer(
                OTHER,
                async () => {
                    await onBlockInserted(5000)
                    expect(getSharedState.forkScheduleAbstain).toBe(false)
                    expect(gauges.fork_schedule_mismatch).toBeUndefined()
                },
                0,
                async () => {
                    throw new Error("connection terminated")
                },
            )
        } finally {
            lenient.mockRestore()
        }
    }, 30000)

    it("runs a round on request, without waiting for a due block", async () => {
        const savedTip = getSharedState.lastBlockNumber
        getSharedState.lastBlockNumber = 5001
        try {
            await withPeer(OTHER, async () => {
                await requestScheduleCheck()
                expect(getSharedState.forkScheduleAbstain).toBe(true)
            })
            await withPeer(TREASURY, async () => {
                await requestScheduleCheck()
                expect(getSharedState.forkScheduleAbstain).toBe(false)
            })
        } finally {
            getSharedState.lastBlockNumber = savedTip
        }
    }, 30000)
})

describe("a treasury mismatch seen at bootstrap", () => {
    const TREASURY = "0x" + "7e".repeat(32)
    const OTHER = "0x" + "11".repeat(32)

    /** One validator whose answers are released by the test, each with the treasury it names. */
    async function withHeldPeer(
        run: (answer: (treasury: string) => void, calls: () => number, setReadFails: (fails: boolean) => void) => Promise<void>,
    ) {
        const PeerManager = (await import("src/libs/peer/PeerManager")).default
        const agreement = await import("src/libs/peer/routines/forkScheduleAgreement")
        const saved = {
            forkConfig: getSharedState.forkConfig,
            chainId: getSharedState.chainId,
            tip: getSharedState.lastBlockNumber,
        }
        getSharedState.forkConfig = {
            gasFeeSeparation: { activationHeight: 0, treasuryAddress: TREASURY },
        } as never
        getSharedState.chainId = 7
        getSharedState.lastBlockNumber = 5000
        // Calls and released answers are paired in order, whichever comes first.
        const waiting: Array<(treasury: string) => void> = []
        const released: string[] = []
        const pair = () => {
            while (waiting.length > 0 && released.length > 0) waiting.shift()!(released.shift()!)
        }
        let called = 0
        const reply = (treasury: string) => {
            const forks = { gasFeeSeparation: { activationHeight: 0, treasuryAddress: treasury } }
            return {
                result: 200,
                response: { chainId: 7, forks, forkScheduleDigest: agreement.forkScheduleDigest(forks as never, 7) },
            }
        }
        const peer = {
            identity: "peer",
            connection: { string: "http://peer:53550" },
            call: () => {
                called++
                return new Promise(resolve => {
                    waiting.push(treasury => resolve(reply(treasury)))
                    pair()
                })
            },
        }
        const getPeers = spyOn(PeerManager, "getInstance").mockReturnValue({
            getPeers: () => [peer],
        } as never)
        let readFails = false
        const validators = spyOn(GCR, "getGCRValidatorsAtBlockOrThrow").mockImplementation((async () => {
            if (readFails) throw new Error("validator read failed")
            return [{ address: "peer" }]
        }) as never)
        const answer = (treasury: string) => {
            released.push(treasury)
            pair()
        }
        try {
            await run(answer, () => called, fails => {
                readFails = fails
            })
        } finally {
            getPeers.mockRestore()
            validators.mockRestore()
            getSharedState.forkConfig = saved.forkConfig
            getSharedState.chainId = saved.chainId
            getSharedState.lastBlockNumber = saved.tip
        }
    }

    it("holds the consensus check until the round queued behind a running one has answered", async () => {
        await withHeldPeer(async (answer, calls) => {
            // A round already running when the mismatch is seen; it asked the peer before.
            const running = onBlockInserted(5000)
            await waitFor(() => calls() === 1)
            void requestScheduleCheck()

            const consensusMayStart = ensureWindowChecked(5000)
            answer(TREASURY)
            answer(OTHER)
            await consensusMayStart
            expect(getSharedState.forkScheduleAbstain).toBe(true)
            expect(calls()).toBe(2)
            await running
        })
    }, 30000)

    it("runs the owed round itself when none is running, then lets consensus go without asking again", async () => {
        await withHeldPeer(async (answer, calls, setReadFails) => {
            const first = requestScheduleCheck()
            answer(TREASURY)
            await first
            expect(calls()).toBe(1)

            // Inconclusive: the validator set cannot be read, so the check stays owed.
            setReadFails(true)
            await requestScheduleCheck()
            setReadFails(false)
            expect(calls()).toBe(1)

            const consensusMayStart = ensureWindowChecked(5000)
            answer(TREASURY)
            await consensusMayStart
            expect(calls()).toBe(2)
            expect(getSharedState.forkScheduleAbstain).toBe(false)

            await ensureWindowChecked(5000)
            expect(calls()).toBe(2)
        })
    }, 30000)
})

describe("the check before the first round inside the window", () => {
    async function withPeers(
        digestOf: (ours: string) => string,
        run: (calls: () => number) => Promise<void>,
    ) {
        const PeerManager = (await import("src/libs/peer/PeerManager")).default
        const agreement = await import("src/libs/peer/routines/forkScheduleAgreement")
        const saved = {
            forkConfig: getSharedState.forkConfig,
            chainId: getSharedState.chainId,
        }
        getSharedState.forkConfig = {
            signatureDomain: { activationHeight: 1000 },
        } as never
        getSharedState.chainId = 1
        const ours = agreement.localScheduleView(getSharedState.forkConfig as never, 1)
        let called = 0
        const peer = {
            identity: "peer",
            connection: { string: "http://peer:53550" },
            call: async () => {
                called++
                return {
                    result: 200,
                    response: {
                        chainId: 1,
                        forks: { signatureDomain: { activationHeight: 1000 } },
                        forkScheduleDigest: digestOf(ours.digest as string),
                    },
                }
            },
        }
        const getPeers = spyOn(PeerManager, "getInstance").mockReturnValue({
            getPeers: () => [peer],
        } as never)
        const validators = spyOn(GCR, "getGCRValidatorsAtBlockOrThrow").mockResolvedValue([
            { address: "peer" },
        ] as never)
        try {
            await run(() => called)
        } finally {
            getPeers.mockRestore()
            validators.mockRestore()
            getSharedState.forkConfig = saved.forkConfig
            getSharedState.chainId = saved.chainId
        }
    }

    it("raises the flag for a restarted node before any block is inserted", async () => {
        await withPeers(() => "a".repeat(64), async () => {
            expect(getSharedState.forkScheduleAbstain).toBe(false)
            await ensureWindowChecked(999)
            expect(getSharedState.forkScheduleAbstain).toBe(true)
            expect(getSharedState.forkScheduleAbstainReason).toContain("http://peer:53550")
        })
    }, 30000)

    it("leaves the flag down when the validators agree, and does not ask again for the same height", async () => {
        await withPeers(ours => ours, async calls => {
            await ensureWindowChecked(999)
            expect(getSharedState.forkScheduleAbstain).toBe(false)
            expect(calls()).toBe(1)
            await ensureWindowChecked(999)
            await ensureWindowChecked(1000 - 1)
            expect(calls()).toBe(1)
        })
    }, 30000)

    it("does nothing outside the window", async () => {
        await withPeers(() => "a".repeat(64), async calls => {
            await ensureWindowChecked(100)
            expect(calls()).toBe(0)
            expect(getSharedState.forkScheduleAbstain).toBe(false)
        })
    }, 30000)

    it("does nothing under the warn policy", async () => {
        usePolicy("warn")
        await withPeers(() => "a".repeat(64), async calls => {
            await ensureWindowChecked(999)
            expect(calls()).toBe(0)
            expect(getSharedState.forkScheduleAbstain).toBe(false)
        })
    }, 30000)

    it("retries on the next call when no validator answered", async () => {
        const PeerManager = (await import("src/libs/peer/PeerManager")).default
        const saved = getSharedState.forkConfig
        getSharedState.forkConfig = {
            signatureDomain: { activationHeight: 1000 },
        } as never
        const getPeers = spyOn(PeerManager, "getInstance").mockReturnValue({
            getPeers: () => [],
        } as never)
        const validators = spyOn(GCR, "getGCRValidatorsAtBlockOrThrow").mockResolvedValue([
            { address: "peer" },
        ] as never)
        try {
            await ensureWindowChecked(999)
            expect(getSharedState.forkScheduleAbstain).toBe(false)
            await ensureWindowChecked(999)
            expect(getPeers).toHaveBeenCalledTimes(2)
        } finally {
            getPeers.mockRestore()
            validators.mockRestore()
            getSharedState.forkConfig = saved
        }
    }, 30000)

    it("waits for a round that is already running instead of starting another", async () => {
        await withPeers(() => "a".repeat(64), async calls => {
            const inserted = onBlockInserted(950)
            await ensureWindowChecked(999)
            await inserted
            expect(calls()).toBe(1)
            expect(getSharedState.forkScheduleAbstain).toBe(true)
        })
    }, 30000)
})

async function waitFor(cond: () => boolean): Promise<void> {
    for (let i = 0; i < 300 && !cond(); i++) {
        await new Promise(r => setTimeout(r, 10))
    }
    expect(cond()).toBe(true)
}
