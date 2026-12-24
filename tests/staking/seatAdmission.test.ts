import { beforeEach, describe, expect, it } from "bun:test"
import {
    MAX_PENDING_SEAT_TXS_PER_SENDER,
    REFUSED_VERDICT_TTL_MS,
    SEAT_ADMISSION_CACHE_CAP,
    SEAT_INTAKE_BURST,
    SEAT_INTAKE_BUSY,
    SEAT_INTAKE_REFILL_MS,
    SEAT_INTAKE_SOURCE_BURST,
    SEAT_INTAKE_SOURCE_REFILL_MS,
    SEAT_TX_RATE_LIMIT,
    SEAT_TX_RATE_WINDOW_MS,
    challengeVerdictKey,
    recordSeatVerdict,
    refusedVerdict,
    refundSeatRate,
    rememberRefused,
    resetSeatAdmissionForTesting,
    seatAdmittedHere,
    seatIntakeRefusal,
    seatIntakeSourceKey,
    seatPoolRefusal,
    seatRateRefusal,
    stakeVerdictKey,
} from "@/features/staking/seatAdmission"

const T0 = 1_800_000_000_000

beforeEach(() => resetSeatAdmissionForTesting())

describe("seat transaction rate", () => {
    it("admits the limit per window, then refuses until the oldest attempt ages out", () => {
        for (let i = 0; i < SEAT_TX_RATE_LIMIT; i++) expect(seatRateRefusal("0xAB", T0 + i)).toBeNull()
        expect(seatRateRefusal("0xab", T0 + 10)).toBe("Too many seat transactions from 0xab: at most 3 every 60s")
        expect(seatRateRefusal("0xab", T0 + SEAT_TX_RATE_WINDOW_MS - 1)).not.toBeNull()
        expect(seatRateRefusal("0xab", T0 + SEAT_TX_RATE_WINDOW_MS)).toBeNull()
    })

    it("does not count refused attempts, so retrying does not extend the wait", () => {
        for (let i = 0; i < SEAT_TX_RATE_LIMIT; i++) seatRateRefusal("0xab", T0)
        for (let i = 0; i < 50; i++) expect(seatRateRefusal("0xab", T0 + 1000 + i)).not.toBeNull()
        for (let i = 0; i < SEAT_TX_RATE_LIMIT; i++) expect(seatRateRefusal("0xab", T0 + SEAT_TX_RATE_WINDOW_MS + i)).toBeNull()
    })

    it("counts each sender on its own", () => {
        for (let i = 0; i < SEAT_TX_RATE_LIMIT; i++) seatRateRefusal("0xab", T0)
        expect(seatRateRefusal("0xcd", T0)).toBeNull()
    })

    it("stays bounded under many fresh senders and still limits a busy one", () => {
        for (let i = 0; i < SEAT_TX_RATE_LIMIT; i++) seatRateRefusal("0xbusy", T0)
        for (let i = 0; i < SEAT_ADMISSION_CACHE_CAP + 5; i++) seatRateRefusal(`0x${i}`, T0 + SEAT_TX_RATE_WINDOW_MS)
        expect(seatRateRefusal("0xnew", T0 + SEAT_TX_RATE_WINDOW_MS)).toBeNull()
    })

    it("evicts the least recently seen senders past the cap, not every sender at once", () => {
        for (let i = 0; i < SEAT_TX_RATE_LIMIT; i++) seatRateRefusal("0xbusy", T0)
        // Fresh senders flood the map while the busy one keeps retrying.
        for (let i = 0; i < 2 * SEAT_ADMISSION_CACHE_CAP; i++) {
            seatRateRefusal(`0xflood${i}`, T0 + 1)
            if (i % 1000 === 0) expect(seatRateRefusal("0xbusy", T0 + 1)).not.toBeNull()
        }
        expect(seatRateRefusal("0xbusy", T0 + 2)).not.toBeNull()
        // The oldest flood senders were evicted, the newest are still counted.
        expect(seatRateRefusal(`0xflood${2 * SEAT_ADMISSION_CACHE_CAP - 1}`, T0 + 2)).toBeNull()
        expect(seatRateRefusal(`0xflood${2 * SEAT_ADMISSION_CACHE_CAP - 1}`, T0 + 2)).toBeNull()
        expect(seatRateRefusal(`0xflood${2 * SEAT_ADMISSION_CACHE_CAP - 1}`, T0 + 2)).not.toBeNull()
    }, 15_000)
})

describe("seat transactions held in the pool", () => {
    it("refuses once a sender holds the cap across any seat transaction types", () => {
        expect(seatPoolRefusal([])).toBeNull()
        expect(seatPoolRefusal(["validatorStake", "native", "native"])).toBeNull()
        expect(seatPoolRefusal(["validatorStake", "validatorChallenge"])).toBe(
            `Sender already holds 2 seat transactions in the pool (at most ${MAX_PENDING_SEAT_TXS_PER_SENDER})`,
        )
        expect(seatPoolRefusal(["validatorUnstake", "validatorExit"])).toBe(
            `Sender already holds 2 seat transactions in the pool (at most ${MAX_PENDING_SEAT_TXS_PER_SENDER})`,
        )
        expect(seatPoolRefusal(["validatorUnstake", "validatorStake"])).toBe(
            `Sender already holds 2 seat transactions in the pool (at most ${MAX_PENDING_SEAT_TXS_PER_SENDER})`,
        )
    })

    it("does not count non-seat transaction types", () => {
        expect(seatPoolRefusal(["native", "identity", "storageProgram", "validatorUnstake"])).toBeNull()
    })
})

describe("refused verdicts", () => {
    it("hold a refusal for the TTL, then forget it", () => {
        const key = stakeVerdictKey("sig", "0xAB")
        expect(refusedVerdict(key, T0)).toBeNull()
        rememberRefused(key, "memo names another", T0)
        expect(refusedVerdict(key, T0 + REFUSED_VERDICT_TTL_MS - 1)).toBe("memo names another")
        expect(refusedVerdict(key, T0 + REFUSED_VERDICT_TTL_MS)).toBeNull()
        expect(refusedVerdict(key, T0)).toBeNull()
    })

    it("key a stake by proof and validator, a challenge by evidence, proof and seat", () => {
        expect(stakeVerdictKey("sig", "0xAB")).toBe(stakeVerdictKey("sig", "0xab"))
        expect(stakeVerdictKey("sig", "0xab")).not.toBe(stakeVerdictKey("sig", "0xcd"))
        rememberRefused(challengeVerdictKey("ev", "proof", "0xab"), "no", T0)
        expect(refusedVerdict(challengeVerdictKey("ev", "proof", "0xAB"), T0)).toBe("no")
        expect(refusedVerdict(challengeVerdictKey("ev", "proof2", "0xab"), T0)).toBeNull()
        expect(refusedVerdict(challengeVerdictKey("ev2", "proof", "0xab"), T0)).toBeNull()
        expect(refusedVerdict(stakeVerdictKey("ev", "0xab"), T0)).toBeNull()
    })

    it("stay bounded when senders fill the cache with fresh keys", () => {
        for (let i = 0; i < SEAT_ADMISSION_CACHE_CAP + 5; i++) rememberRefused(stakeVerdictKey(`s${i}`, "0xab"), "no", T0)
        expect(refusedVerdict(stakeVerdictKey(`s${SEAT_ADMISSION_CACHE_CAP + 4}`, "0xab"), T0)).toBe("no")
        // Only the oldest went to make room.
        expect(refusedVerdict(stakeVerdictKey("s4", "0xab"), T0)).toBeNull()
        expect(refusedVerdict(stakeVerdictKey("s5", "0xab"), T0)).toBe("no")
    })
})

describe("this node's seat verdicts", () => {
    it("admit on success, withdraw on a refusal, and ignore an unanswered read", () => {
        expect(seatAdmittedHere("0xtx")).toBe(false)
        recordSeatVerdict("0xtx", { success: true })
        expect(seatAdmittedHere("0xtx")).toBe(true)
        recordSeatVerdict("0xtx", { success: false, unreachable: true })
        expect(seatAdmittedHere("0xtx")).toBe(true)
        recordSeatVerdict("0xtx", { success: false })
        expect(seatAdmittedHere("0xtx")).toBe(false)
    })

    it("hold at most the cap, forgetting the oldest", () => {
        for (let i = 0; i <= SEAT_ADMISSION_CACHE_CAP; i++) recordSeatVerdict(`0x${i}`, { success: true })
        expect(seatAdmittedHere("0x0")).toBe(false)
        expect(seatAdmittedHere(`0x${SEAT_ADMISSION_CACHE_CAP}`)).toBe(true)
    })
})

describe("global seat-transaction intake budget", () => {
    it("refuses seat-transaction intake past the budget and refills steadily", async () => {
        const mod = (await import("@/features/staking/seatAdmission")) as Record<string, any>
        const burst: number = mod.SEAT_INTAKE_BURST
        const refillMs: number = mod.SEAT_INTAKE_REFILL_MS
        const check: (now?: number, local?: boolean) => string | null = mod.seatIntakeRefusal
        expect(typeof check).toBe("function")
        for (let i = 0; i < burst; i++) expect(check(T0)).toBeNull()
        expect(check(T0)).toBe("seat transaction intake busy")
        expect(check(T0 + refillMs - 1)).toBe("seat transaction intake busy")
        expect(check(T0 + refillMs)).toBeNull()
        expect(check(T0 + refillMs)).toBe("seat transaction intake busy")
    })

    it("takes local intake past the budget without spending tokens", async () => {
        const mod = (await import("@/features/staking/seatAdmission")) as Record<string, any>
        const burst: number = mod.SEAT_INTAKE_BURST
        const check: (now?: number, local?: boolean) => string | null = mod.seatIntakeRefusal
        for (let i = 0; i < burst; i++) expect(check(T0)).toBeNull()
        expect(check(T0)).toBe("seat transaction intake busy")
        expect(check(T0, true)).toBeNull()
        expect(check(T0, true)).toBeNull()
    })

    it("refunds a single rate attempt at a timestamp without dropping earlier ones", () => {
        expect(seatRateRefusal("0xAB", T0)).toBeNull()
        expect(seatRateRefusal("0xAB", T0)).toBeNull()
        expect(seatRateRefusal("0xAB", T0)).toBeNull()
        expect(seatRateRefusal("0xab", T0)).not.toBeNull()
        refundSeatRate("0xab", T0)
        expect(seatRateRefusal("0xab", T0 + 1)).toBeNull()
        expect(seatRateRefusal("0xab", T0 + 2)).not.toBeNull()
    })

    it("resets refill tracking on a backward clock step without granting credit, and caps forward refill", async () => {
        const mod = (await import("@/features/staking/seatAdmission")) as Record<string, any>
        const burst: number = mod.SEAT_INTAKE_BURST
        const refillMs: number = mod.SEAT_INTAKE_REFILL_MS
        const check: (now?: number, local?: boolean) => string | null = mod.seatIntakeRefusal

        // Drain the bucket at T0.
        for (let i = 0; i < burst; i++) expect(check(T0)).toBeNull()
        expect(check(T0)).toBe("seat transaction intake busy")

        // Backward step of 60 s: grants no credit immediately, but resumes refilling from the new time.
        const steppedBack = T0 - 60_000
        expect(check(steppedBack)).toBe("seat transaction intake busy")

        // After 10 s (5 * refillMs), 5 tokens are available and the 6th is refused.
        const after10s = steppedBack + 5 * refillMs
        for (let i = 0; i < 5; i++) expect(check(after10s)).toBeNull()
        expect(check(after10s)).toBe("seat transaction intake busy")

        // Forward step of 1 h: credit is capped at SEAT_INTAKE_BURST, not more.
        const after1h = after10s + 3_600_000
        for (let i = 0; i < burst; i++) expect(check(after1h)).toBeNull()
        expect(check(after1h)).toBe("seat transaction intake busy")
    })
})

describe("seat intake by source", () => {
    const client = (id: string) => ({ kind: "client" as const, id })
    const peer = (id: string) => ({ kind: "peer" as const, id })

    it("lets one client take only its share, leaving the lane to other clients", () => {
        for (let i = 0; i < SEAT_INTAKE_SOURCE_BURST; i++) {
            expect(seatIntakeRefusal(T0, false, client("198.51.100.7"))).toBeNull()
        }
        // A stream from that address is refused without spending the lane
        for (let i = 0; i < 50; i++) {
            expect(seatIntakeRefusal(T0 + i * 100, false, client("198.51.100.7"))).toBe(SEAT_INTAKE_BUSY)
        }
        expect(seatIntakeRefusal(T0 + 5_000, false, client("203.0.113.9"))).toBeNull()
        expect(seatIntakeRefusal(T0 + SEAT_INTAKE_SOURCE_REFILL_MS, false, client("198.51.100.7"))).toBeNull()
    })

    it("counts every address of an IPv6 /64 as one client", () => {
        for (let i = 0; i < SEAT_INTAKE_SOURCE_BURST; i++) {
            expect(seatIntakeRefusal(T0, false, client(`2001:db8:1:2::${i + 1}`))).toBeNull()
        }
        expect(seatIntakeRefusal(T0, false, client("2001:db8:1:2:ffff::9"))).toBe(SEAT_INTAKE_BUSY)
        expect(seatIntakeRefusal(T0, false, client("2001:db8:1:3::1"))).toBeNull()
        expect(seatIntakeSourceKey("client", "::ffff:198.51.100.7")).toBe("client:198.51.100.7")
    })

    it("keeps judging relayed seat txs while clients keep the client lane empty", () => {
        let id = 0
        // Many client addresses together drain the client lane
        for (let i = 0; i < SEAT_INTAKE_BURST; i++) seatIntakeRefusal(T0, false, client(`192.0.2.${id++}`))
        expect(seatIntakeRefusal(T0, false, client(`192.0.2.${id++}`))).toBe(SEAT_INTAKE_BUSY)
        expect(seatIntakeRefusal(T0, false, peer("0x" + "aa".repeat(32)))).toBeNull()
        expect(seatIntakeRefusal(T0, false, peer("0x" + "bb".repeat(32)))).toBeNull()
        // and the client lane refills at its own pace
        expect(seatIntakeRefusal(T0 + SEAT_INTAKE_REFILL_MS, false, client(`192.0.2.${id++}`))).toBeNull()
    })

    it("leaves room for another client while five client sources ask as fast as they may", () => {
        const flooders = ["192.0.2.1", "192.0.2.2", "192.0.2.3", "2001:db8:1::1", "2001:db8:2::1"]
        let admitted = 0
        // Two minutes: the five ask every 200 ms, an honest sixth every 2 s
        for (let t = 0; t <= 120_000; t += 200) {
            for (const f of flooders) seatIntakeRefusal(T0 + t, false, client(f))
            if (t % 2_000 === 0 && t >= 2_000) {
                if (seatIntakeRefusal(T0 + t, false, client("203.0.113.50")) === null) admitted++
            }
        }
        // The sixth takes its share whenever it asks within it
        expect(admitted).toBeGreaterThanOrEqual(SEAT_INTAKE_SOURCE_BURST + 1)
    })

    it("spends nothing of the lane when the source is refused", () => {
        for (let i = 0; i < SEAT_INTAKE_SOURCE_BURST; i++) seatIntakeRefusal(T0, false, client("198.51.100.7"))
        for (let i = 0; i < 10; i++) seatIntakeRefusal(T0, false, client("198.51.100.7"))
        const left = SEAT_INTAKE_BURST - SEAT_INTAKE_SOURCE_BURST
        for (let i = 0; i < left; i++) expect(seatIntakeRefusal(T0, false, client(`192.0.2.${i}`))).toBeNull()
        expect(seatIntakeRefusal(T0, false, client("192.0.2.200"))).toBe(SEAT_INTAKE_BUSY)
    })
})
