/**
 * Under `phaseReplySigning` a member acts on its secretary's answer to a
 * phase report only when the secretary signed it over the nonce the member
 * sent. An answer made up on the path between them (a refusal, a mismatch)
 * reads as no answer: the member reports again, and when every report gets
 * such an answer it handles the secretary as one that does not answer.
 */

import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test"
import nacl from "tweetnacl"
import { mockSecretaryDeps } from "./secretaryManager.testMocks"

const secretaryKeys = nacl.sign.keyPair()
const hex = (bytes: Uint8Array) => "0x" + Buffer.from(bytes).toString("hex")
const S = hex(secretaryKeys.publicKey)
const A = "0x" + "aa".repeat(32)
const BLOCK = 101
const NOW = 1_794_665_700

const sharedState: Record<string, any> = {
    lastBlockNumber: BLOCK - 1,
    lastBlockHash: "hash-100",
    publicKeyHex: A,
    shardSize: 2,
    signingAlgorithm: "ed25519",
    forkConfig: {},
}

mockSecretaryDeps(sharedState)
mock.module("src/libs/utils/calibrateTime", () => ({
    getNetworkTimestamp: () => NOW,
}))
mock.module("src/libs/blockchain/validation/txValidatorPool", () => ({
    __esModule: true,
    default: {
        getInstance: () => ({
            verify: async (signed: {
                message: Uint8Array
                signature: Uint8Array
                publicKey: Uint8Array
            }) =>
                nacl.sign.detached.verify(
                    signed.message,
                    signed.signature,
                    signed.publicKey,
                ),
        }),
    },
}))

const secretaryModule = await import("./secretaryManager")
const secretaryManager = secretaryModule.default
const { phaseReplyNeedsProof } = secretaryModule
const { phaseReplyMessage, phaseReplyVerdict, withPhaseReplyProof } =
    await import("./phaseReplyAuth")
const waiter = (await import("src/utilities/waiter")).Waiter

type Answer = {
    result: number
    response: unknown
    require_reply: boolean
    extra: any
}

/** What the secretary's committee check answers a member it does not seat. */
const mismatch = (): Answer => ({
    result: 401,
    response: "Sender not in the consensus",
    require_reply: false,
    extra: { reason: "committeeMismatch", blockRef: BLOCK, seed: "other", secretary: S, shard: [S] },
})

/** The answer signed by the secretary over `nonce` and the report's fields. */
function signedBySecretary(answer: Answer, params: unknown[], nonce?: string, member = A) {
    const verdict = phaseReplyVerdict(
        {
            nonce: nonce ?? (params[4] as string),
            member,
            phase: params[0],
            seed: params[1],
            blockRef: params[2],
        },
        answer,
    )
    const signature = nacl.sign.detached(
        phaseReplyMessage(verdict),
        secretaryKeys.secretKey,
    )
    return withPhaseReplyProof(answer as any, {
        signature: {
            type: "ed25519",
            data: Buffer.from(signature).toString("hex"),
        },
    })
}

let reports: unknown[][]
let pings: number
let answer: (params: unknown[], n: number) => Answer

function peer(identity: string) {
    return {
        identity,
        connection: { string: `http://${identity.slice(2, 6)}` },
        isLocalNode: identity === A,
        sync: { block: BLOCK - 1, block_hash: "hash-100" },
        connect: async () => {
            if (identity === S) pings++
            return true
        },
        call: async (): Promise<Answer> => ({
            result: 200,
            response: [1],
            require_reply: false,
            extra: null,
        }),
        longCall: async (request: any): Promise<Answer> => {
            const { params } = request.params[0]
            reports.push(params)
            return answer(params, reports.length)
        },
    }
}

function startAttempt() {
    const manager = secretaryManager.getInstance(BLOCK, true)
    manager.shard = {
        CVSA: "seed",
        members: [peer(S), peer(A)],
        validationPhases: {},
        secretaryKey: S,
        blockRef: BLOCK,
    } as any
    manager.ourKey = A
    manager.initializeValidationPhases()
    manager.blockTimestamp = null
    ;(manager as any)._greenlight_timeout = 150
    const mismatches = spyOn(manager, "reportCommitteeMismatch")
    return { manager, mismatches }
}

async function report(manager: InstanceType<typeof secretaryManager>) {
    await manager.setOurValidatorPhase(1, true)
    try {
        return await manager.sendOurValidatorPhaseToSecretary(0)
    } catch (error) {
        return error
    }
}

const activeAt = (height: number | null) => {
    sharedState.forkConfig = { phaseReplySigning: { activationHeight: height } }
}

beforeEach(() => {
    ;(secretaryManager as any).instances.clear()
    waiter.waitList.clear()
    waiter.preHeld.clear()
    reports = []
    pings = 0
    activeAt(0)
})

describe("a member's phase report", () => {
    test("carries a fresh nonce each time, after the untaken list's place", async () => {
        const { manager } = startAttempt()
        answer = () => mismatch()

        await report(manager)

        expect(reports.length).toBe(3)
        for (const params of reports) {
            expect(params).toHaveLength(5)
            expect(params[3]).toBeNull()
            expect(params[4]).toMatch(/^[0-9a-f]{32}$/)
        }
        expect(new Set(reports.map(p => p[4])).size).toBe(3)
    })
})

describe("the secretary's answer under phaseReplySigning", () => {
    test("a refusal it signed ends the attempt as before", async () => {
        const { manager, mismatches } = startAttempt()
        answer = params => signedBySecretary(mismatch(), params)

        const result = await report(manager)

        expect(result).toBe("abortConsensus")
        expect(reports.length).toBe(1)
        expect(mismatches).toHaveBeenCalledTimes(1)
        expect(pings).toBe(0)
    })

    test("an unsigned refusal reads as no answer: the member reports again and takes the signed one", async () => {
        const { manager, mismatches } = startAttempt()
        answer = (params, n) =>
            n === 1 ? mismatch() : signedBySecretary(mismatch(), params)

        const result = await report(manager)

        expect(result).toBe("abortConsensus")
        expect(reports.length).toBe(2)
        expect(mismatches).toHaveBeenCalledTimes(1)
    })

    test("refusals that are never signed leave the secretary unreachable, not a mismatch", async () => {
        const { manager, mismatches } = startAttempt()
        answer = () => mismatch()

        await report(manager)

        expect(reports.length).toBe(3)
        expect(mismatches).not.toHaveBeenCalled()
        // Handled as a secretary that does not take reports
        expect(pings).toBeGreaterThan(0)
    })

    test("a signed answer to an earlier report does not end this one", async () => {
        const { manager, mismatches } = startAttempt()
        const earlier = "0".repeat(32)
        answer = params => signedBySecretary(mismatch(), params, earlier)

        await report(manager)

        expect(reports.length).toBe(3)
        expect(mismatches).not.toHaveBeenCalled()
    })

    for (const [label, forged] of [
        ["refusal", () => ({ ...mismatch(), response: "Max retries reached" })],
        [
            "newer round",
            () => ({
                result: 200,
                response: "Max retries reached",
                require_reply: false,
                extra: { greenlight: false, timestamp: NOW + 60, blockRef: BLOCK },
            }),
        ],
    ] as const) {
        test(`a ${label} dressed as our own transport failure still needs the signature`, async () => {
            const { manager, mismatches } = startAttempt()
            const superseded = spyOn(manager as any, "leaveSupersededRound")
            answer = () => forged()

            await report(manager)

            // Read as unsigned each time, then as a secretary that does not answer
            expect(reports.length).toBe(3)
            expect(mismatches).not.toHaveBeenCalled()
            expect(superseded).not.toHaveBeenCalled()
            expect(pings).toBeGreaterThan(0)
        })
    }

    test("an answer signed under another algorithm does not count", async () => {
        const { manager, mismatches } = startAttempt()
        answer = params => {
            const signed = signedBySecretary(mismatch(), params)
            signed.extra.phaseReply.signature.type = "ml-dsa"
            return signed
        }

        await report(manager)

        expect(reports.length).toBe(3)
        expect(mismatches).not.toHaveBeenCalled()
    })

    test("an answer the secretary signed for another member's report does not count", async () => {
        const { manager, mismatches } = startAttempt()
        // Another member sent a report with our nonce and got this refusal
        answer = params => signedBySecretary(mismatch(), params, undefined, "0x" + "bb".repeat(32))

        await report(manager)

        expect(reports.length).toBe(3)
        expect(mismatches).not.toHaveBeenCalled()
    })

    test("an answer signed for a report with another seed does not count", async () => {
        const { manager, mismatches } = startAttempt()
        answer = params => signedBySecretary(mismatch(), [params[0], "forged-seed", ...params.slice(2)])

        await report(manager)

        expect(reports.length).toBe(3)
        expect(mismatches).not.toHaveBeenCalled()
    })

    test("our key in either spelling names us", async () => {
        const { manager, mismatches } = startAttempt()
        answer = params => signedBySecretary(mismatch(), params, undefined, A.slice(2).toUpperCase())

        const result = await report(manager)

        expect(result).toBe("abortConsensus")
        expect(mismatches).toHaveBeenCalledTimes(1)
    })

    test("a signed answer edited on the way does not count", async () => {
        const { manager, mismatches } = startAttempt()
        // Signed as a plain refusal, delivered as a committee mismatch
        answer = params => {
            const signed = signedBySecretary(
                { ...mismatch(), result: 400, extra: { blockRef: BLOCK } },
                params,
            )
            return { ...signed, result: 401, extra: { ...signed.extra, reason: "committeeMismatch" } }
        }

        await report(manager)

        expect(reports.length).toBe(3)
        expect(mismatches).not.toHaveBeenCalled()
    })
})

describe("before phaseReplySigning", () => {
    test("an unsigned refusal still ends the attempt", async () => {
        activeAt(null)
        const { manager, mismatches } = startAttempt()
        answer = () => mismatch()

        const result = await report(manager)

        expect(result).toBe("abortConsensus")
        expect(reports.length).toBe(1)
        expect(mismatches).toHaveBeenCalledTimes(1)
    })
})

describe("phaseReplyNeedsProof", () => {
    const remote = { isLocalNode: false } as any
    const answerWith = (result: number, response: unknown = "") =>
        ({ result, response, require_reply: false, extra: null }) as any

    test("asks for a proof on what the secretary decides, from the activation height", () => {
        activeAt(BLOCK)
        for (const result of [200, 400, 401]) {
            expect(phaseReplyNeedsProof(answerWith(result), remote, BLOCK)).toBe(true)
            expect(phaseReplyNeedsProof(answerWith(result), remote, BLOCK - 1)).toBe(false)
        }
    })

    test("not on transport failures, which a path could cause by dropping the report", () => {
        expect(phaseReplyNeedsProof(answerWith(500), remote, BLOCK)).toBe(false)
        expect(
            phaseReplyNeedsProof(answerWith(400, "Max retries reached"), remote, BLOCK),
        ).toBe(false)
        // The same text on a refusal or an acceptance is not a transport failure
        expect(
            phaseReplyNeedsProof(answerWith(401, "Max retries reached"), remote, BLOCK),
        ).toBe(true)
        expect(
            phaseReplyNeedsProof(answerWith(200, "Max retries reached"), remote, BLOCK),
        ).toBe(true)
    })

    test("not when we are the secretary", () => {
        expect(
            phaseReplyNeedsProof(answerWith(401), { isLocalNode: true } as any, BLOCK),
        ).toBe(false)
    })
})
