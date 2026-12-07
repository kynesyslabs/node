import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { mockDatasource, mockLogger, mockXmLocalSdk } from "@/utilities/testSupport/coreMocks"

/**
 * Under zkEnrollmentBinding an identity commitment is enrolled only from an
 * account that holds a linked web2 identity for the commitment's provider:
 * one commitment per account and provider, and one per linked identity,
 * counting the commitments of earlier blocks and earlier transactions of
 * the same block. Before the fork enrolment is as it was.
 */

/** identity_commitments as the block commits leave it. */
const rows: Record<string, unknown>[] = []
const imported = new Set<string>()
let failingRead: string | null = null
const repository = {
    findOne: async ({ where }: { where: Record<string, unknown> }) => {
        if (failingRead && failingRead in where) throw new Error("Database read unavailable")
        return rows.find(row => Object.entries(where).every(([key, value]) => row[key] === value)) ?? null
    },
    findOneBy: async ({ identityKey }: { identityKey: string }) => {
        if (failingRead === "identityKey") throw new Error("Database read unavailable")
        return imported.has(identityKey) ? { identityKey } : null
    },
    insert: async (row: Record<string, unknown>) => {
        rows.push({ ...row })
    },
}
mockDatasource(repository)
mockLogger()
mockXmLocalSdk()

const { cloneDefaultForkConfig } = await import("@/forks/forkConfig")
const { getSharedState } = await import("@/utilities/sharedState")
const { applyZkCommitmentAdd } = await import("./zkRoutines")
const { StateReadError: stateReadError } = await import("../../stateReadError")
const { checkIdentityAdmission } = await import("@/libs/blockchain/validation/identityAdmission")
const { default: identityManager } = await import("@/libs/blockchain/gcr/gcr_routines/identityManager")
const { default: handleIdentityRequest } = await import(
    "@/libs/network/routines/transactions/handleIdentityRequest"
)

const A = "0x" + "a1".repeat(32)
const B = "0x" + "b2".repeat(32)

/** An account row holding the given web2 links. */
const account = (pubkey: string, web2?: Record<string, unknown[]>): any => ({
    pubkey,
    identities: web2 ? { web2 } : {},
})
const link = (userId: unknown) => ({ userId, username: "alice", proofType: "tlsn" })

let next = 0
const commitment = (sender: string, provider = "github") => ({
    type: "identity",
    operation: "zk_commitmentadd",
    account: sender,
    txhash: "aa".repeat(32),
    data: {
        commitment_hash: (++next).toString(16).padStart(64, "0"),
        provider,
        timestamp: 1_760_000_000_000,
    },
})

/**
 * Applies the commitments as one block, in order, on one set of caches, then
 * commits the rows of those that passed. Each entry is the sending account.
 */
async function block(...txs: [ReturnType<typeof commitment>, any][]) {
    const entities: any = { accounts: new Map(), zkCommitments: new Map() }
    const results = []
    for (const [edit, sender] of txs) {
        results.push(await applyZkCommitmentAdd(edit, false, entities, sender))
    }
    const em: any = { getRepository: () => repository }
    for (const result of results) if (result.success) await result.deferredWrite?.(em)
    return results
}

/** Schedules zkEnrollmentBinding at `height` with the link forks of a mainnet genesis on. */
const forkAt = (height: number | null) => {
    const config = cloneDefaultForkConfig()
    config.tlsnProofEnforcement.activationHeight = 0
    config.keylessWeb2Identity.activationHeight = 0
    config.telegramSenderBinding.activationHeight = 0
    config.editBinding.activationHeight = 0
    config.l2psSettlement.activationHeight = 0
    config.identityCarryover.activationHeight = 0
    config.zkEnrollmentBinding.activationHeight = height
    getSharedState.forkConfig = config
}

let saved: { forkConfig: any; lastBlockNumber: number }
beforeEach(() => {
    saved = { forkConfig: getSharedState.forkConfig, lastBlockNumber: getSharedState.lastBlockNumber }
    getSharedState.lastBlockNumber = 500
    forkAt(0)
    rows.length = 0
    imported.clear()
    failingRead = null
})
afterEach(() => {
    getSharedState.forkConfig = saved.forkConfig
    getSharedState.lastBlockNumber = saved.lastBlockNumber
})

describe("identity commitment enrolment under zkEnrollmentBinding", () => {
    it("refuses an account with no linked identity for the provider", async () => {
        for (const sender of [account(A), account(A, {}), account(A, { telegram: [link(7)] })]) {
            const [result] = await block([commitment(A), sender])
            expect(result.success).toBe(false)
            expect(result.message).toBe("The sending account has no linked github identity")
            expect(result.deferredWrite).toBeUndefined()
        }
        expect(rows).toHaveLength(0)
    })

    it("does not count a linked id that has no canonical form", async () => {
        const [result] = await block([commitment(A), account(A, { github: [link("042"), link(" 42"), link(null)] })])
        expect(result.success).toBe(false)
        expect(result.message).toBe("The sending account has no linked github identity")
    })

    it("refuses an account whose only linked identity was carried over at genesis", async () => {
        imported.add("web2:github:42")
        for (const userId of [42, "42"]) {
            const [result] = await block([commitment(A), account(A, { github: [link(userId)] })])
            expect(result.success).toBe(false)
            expect(result.message).toBe(
                "This github identity came over at genesis; link it again on this network to back an identity commitment",
            )
            expect(result.deferredWrite).toBeUndefined()
        }
        expect(rows).toHaveLength(0)
    })

    it("enrols a carried-over id relinked through TLSNotary when keylessWeb2Identity is active from block 0", async () => {
        getSharedState.forkConfig.keylessWeb2Identity.activationHeight = 0
        imported.add("web2:github:42")
        const [carried] = await block([commitment(A), account(A, { github: [link(42)] })])
        expect(carried.success).toBe(false)
        const relinked = { ...link(42), attestationId: "ab".repeat(16) }
        const [result] = await block([commitment(A), account(A, { github: [relinked] })])
        expect(result.success).toBe(true)
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({ account: A, provider: "github", providerUserId: "42" })
    })

    it("never counts a carried-over id when keylessWeb2Identity starts after block 0", async () => {
        getSharedState.forkConfig.keylessWeb2Identity.activationHeight = 100
        imported.add("web2:github:42")
        const relinked = { ...link(42), attestationId: "ab".repeat(16) }
        for (const stored of [link(42), relinked]) {
            const [result] = await block([commitment(A), account(A, { github: [stored] })])
            expect(result.success).toBe(false)
            expect(result.message).toBe(
                "This github identity came over at genesis and cannot back an identity commitment",
            )
            expect(result.deferredWrite).toBeUndefined()
        }
        expect(rows).toHaveLength(0)
        const [other] = await block([commitment(A), account(A, { github: [relinked, link(43)] })])
        expect(other.success).toBe(true)
        expect(rows[0]).toMatchObject({ account: A, provider: "github", providerUserId: "43" })
    })

    it("refuses a telegram id carried over at genesis however its link is stored", async () => {
        imported.add("web2:telegram:7")
        for (const stored of [link(7), { ...link(7), attestationId: "ab".repeat(16) }]) {
            const [result] = await block([commitment(A, "telegram"), account(A, { telegram: [stored] })])
            expect(result.success).toBe(false)
            expect(result.message).toBe(
                "This telegram identity came over at genesis and cannot back an identity commitment",
            )
        }
        expect(rows).toHaveLength(0)
    })

    it("enrols with the later linked identity when the first was carried over at genesis", async () => {
        imported.add("web2:github:42")
        const [result] = await block([commitment(A), account(A, { github: [link(42), link(43)] })])
        expect(result.success).toBe(true)
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({ account: A, provider: "github", providerUserId: "43" })
    })

    it("requires account binding while enrolment binding is active", async () => {
        getSharedState.forkConfig.editBinding.activationHeight = null
        const sender = account(A, { github: [link(42)] })
        const [refused] = await block([commitment(A), sender])
        expect(refused.success).toBe(false)
        expect(refused.message).toBe("Identity commitment enrolment needs account binding")
        expect(refused.deferredWrite).toBeUndefined()
        expect(rows).toHaveLength(0)
        getSharedState.forkConfig.editBinding.activationHeight = 0
        expect((await block([commitment(A), sender]))[0].success).toBe(true)
    })

    it("refuses enrolment while neither l2psSettlement nor l2psGate is active", async () => {
        getSharedState.forkConfig.l2psSettlement.activationHeight = null
        const sender = account(A, { github: [link(42)] })
        const [refused] = await block([commitment(A), sender])
        expect(refused.success).toBe(false)
        expect(refused.message).toBe("Identity commitment enrolment needs account binding")
        expect(rows).toHaveLength(0)
        getSharedState.forkConfig.l2psGate.activationHeight = 0
        expect((await block([commitment(A), sender]))[0].success).toBe(true)
    })

    it("enrols a commitment from an account with a linked identity, recording the account and the linked id", async () => {
        const [result] = await block([commitment(A), account(A, { github: [link(42)] })])
        expect(result.success).toBe(true)
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({ provider: "github", account: A, providerUserId: "42", leafIndex: -1 })
    })

    it("refuses a second commitment from the same account and provider in a later block", async () => {
        const sender = account(A, { github: [link(42), link(43)] })
        expect((await block([commitment(A), sender]))[0].success).toBe(true)
        const [again] = await block([commitment(A), sender])
        expect(again.success).toBe(false)
        expect(again.message).toBe("The sending account already has a github identity commitment")
        expect(again.deferredWrite).toBeUndefined()
        expect(rows).toHaveLength(1)
    })

    it("refuses a second commitment from the same account and provider in the same block", async () => {
        const sender = account(A, { github: [link(42), link(43)] })
        const [first, second] = await block([commitment(A), sender], [commitment(A), sender])
        expect(first.success).toBe(true)
        expect(second.success).toBe(false)
        expect(second.message).toBe("The sending account already has a github identity commitment")
        expect(rows).toHaveLength(1)
    })

    it("refuses a second account linked to the same web2 user id in a later block, whichever way the id is written", async () => {
        expect((await block([commitment(A), account(A, { github: [link(42)] })]))[0].success).toBe(true)
        for (const userId of [42, "42"]) {
            const [other] = await block([commitment(B), account(B, { github: [link(userId)] })])
            expect(other.success).toBe(false)
            expect(other.message).toBe(
                "Every linked github identity of the sending account already backs an identity commitment",
            )
        }
        expect(rows).toHaveLength(1)
    })

    it("refuses a second account linked to the same web2 user id in the same block", async () => {
        const [first, second] = await block(
            [commitment(A), account(A, { github: [link("42")] })],
            [commitment(B), account(B, { github: [link(42)] })],
        )
        expect(first.success).toBe(true)
        expect(second.success).toBe(false)
        expect(second.message).toBe(
            "Every linked github identity of the sending account already backs an identity commitment",
        )
        expect(rows).toHaveLength(1)
    })

    it("binds another account to a linked identity of its own that backs no commitment yet", async () => {
        const [first, second] = await block(
            [commitment(A), account(A, { github: [link(42)] })],
            [commitment(B), account(B, { github: [link(42), link(43)] })],
        )
        expect(first.success).toBe(true)
        expect(second.success).toBe(true)
        expect(rows.map(row => [row.account, row.providerUserId])).toEqual([
            [A, "42"],
            [B, "43"],
        ])
    })

    it("accepts a different provider on the same account", async () => {
        const sender = account(A, { github: [link(42)], discord: [link("99")], telegram: [link(7)] })
        const [github, discord] = await block([commitment(A, "github"), sender], [commitment(A, "discord"), sender])
        expect(github.success).toBe(true)
        expect(discord.success).toBe(true)
        const [telegram] = await block([commitment(A, "telegram"), sender])
        expect(telegram.success).toBe(true)
        expect(rows.map(row => row.provider)).toEqual(["github", "discord", "telegram"])
    })

    it("refuses a provider without the forks it needs", async () => {
        const [domain] = await block([commitment(A, "domain"), account(A, { domain: [link(1)] })])
        expect(domain.success).toBe(false)
        expect(domain.message).toBe("domain identities cannot back an identity commitment on this network")
        // github qualifies under keylessWeb2Identity and tlsnVerified (or
        // tlsnProofEnforcement), so it is refused without keylessWeb2Identity.
        getSharedState.forkConfig.keylessWeb2Identity.activationHeight = null
        const [github] = await block([commitment(A), account(A, { github: [link(42)] })])
        expect(github.success).toBe(false)
        expect(github.message).toBe("github identities cannot back an identity commitment on this network")
        expect(rows).toHaveLength(0)
    })

    it("refuses a commitment with no sending account", async () => {
        const [result] = await block([commitment(A), undefined])
        expect(result.success).toBe(false)
        expect(result.message).toBe("Identity commitment has no sending account")
    })

    it("binds from its height at the tip", async () => {
        forkAt(501)
        expect((await block([commitment(A), account(A)]))[0].success).toBe(true)
        forkAt(500)
        expect((await block([commitment(A), account(A)]))[0].success).toBe(false)
    })
})

describe("identity commitment state reads", () => {
    for (const [name, key] of [
        ["account and provider", "account"],
        ["provider and user id", "providerUserId"],
        ["tree", "treeId"],
        ["commitment hash", "commitmentHash"],
        ["genesis imported identity", "identityKey"],
    ]) {
        it(`throws StateReadError when the ${name} read fails at apply`, async () => {
            failingRead = key
            const entities: any = { accounts: new Map(), zkCommitments: new Map() }
            await expect(
                applyZkCommitmentAdd(commitment(A), false, entities, account(A, { github: [link(42)] })),
            ).rejects.toBeInstanceOf(stateReadError)
            expect(entities.zkCommitments.size).toBe(0)
            expect(rows).toHaveLength(0)
        })
        if (key !== "commitmentHash") {
            it(`throws StateReadError when the ${name} read fails during simulation`, async () => {
                failingRead = key
                await expect(
                    applyZkCommitmentAdd(commitment(A), true, undefined, account(A, { github: [link(42)] })),
                ).rejects.toBeInstanceOf(stateReadError)
                expect(rows).toHaveLength(0)
            })
        }
    }
})

describe("identity commitment enrolment before zkEnrollmentBinding", () => {
    it("keeps enrolment unchanged for a carried-over link without reading its genesis record", async () => {
        forkAt(null)
        getSharedState.forkConfig.editBinding.activationHeight = null
        imported.add("web2:github:42")
        failingRead = "identityKey"
        const [result] = await block([commitment(A), account(A, { github: [link(42)] })])
        expect(result.success).toBe(true)
        expect(rows[0].account).toBeUndefined()
        expect(rows[0].providerUserId).toBeUndefined()
    })

    it("enrols every well-formed commitment as before: no linked identity needed, none recorded, no limit", async () => {
        forkAt(null)
        const results = [
            ...(await block([commitment(A), account(A)], [commitment(A), account(A)])),
            ...(await block([commitment(A), account(A)], [commitment(B), undefined])),
        ]
        expect(results.map(result => result.success)).toEqual([true, true, true, true])
        expect(rows).toHaveLength(4)
        for (const row of rows) {
            expect(row.account).toBeUndefined()
            expect(row.providerUserId).toBeUndefined()
        }
    })
})

describe("identity commitment enrolment at the identity request", () => {
    const request = (sender: string, provider = "github") =>
        ({
            content: {
                type: "identity",
                from_ed25519_address: sender,
                data: ["identity", { method: "zk_commitmentadd", context: "zk", payload: [commitment(sender, provider).data] }],
            },
        }) as any
    let identities: ReturnType<typeof spyOn>
    beforeEach(() => {
        identities = spyOn(identityManager, "getIdentities").mockImplementation(async (address: string) =>
            address === B ? { github: [link(42)], domain: [link(1)] } : {},
        )
    })
    afterEach(() => identities.mockRestore())

    for (const [name, key] of [
        ["account and provider", "account"],
        ["provider and user id", "providerUserId"],
        ["genesis imported identity", "identityKey"],
    ]) {
        it(`refuses admission when the ${name} read fails`, async () => {
            failingRead = key
            const result = await checkIdentityAdmission(request(B))
            expect(result.ok).toBe(false)
            if (result.ok === false) expect(result.reason).toContain("State read failed")
            expect(rows).toHaveLength(0)
        })
    }

    it("refuses a carried-over link at the identity request and admission", async () => {
        imported.add("web2:github:42")
        const message =
            "This github identity came over at genesis; link it again on this network to back an identity commitment"
        expect(await handleIdentityRequest(request(B), B)).toEqual({ success: false, message })
        expect(await checkIdentityAdmission(request(B))).toEqual({ ok: false, reason: message })
    })

    it("refuses under the fork what apply would refuse, with the same message", async () => {
        expect(await handleIdentityRequest(request(A), A)).toEqual({
            success: false,
            message: "The sending account has no linked github identity",
        })
        expect(await handleIdentityRequest(request(B, "domain"), B)).toEqual({
            success: false,
            message: "domain identities cannot back an identity commitment on this network",
        })
        expect(await handleIdentityRequest(request(B), B)).toEqual({ success: true, message: "ZK commitment accepted" })
        expect((await block([commitment(B), account(B, { github: [link(42)] })]))[0].success).toBe(true)
        expect(await handleIdentityRequest(request(B), B)).toEqual({
            success: false,
            message: "The sending account already has a github identity commitment",
        })
    })

    it("admits as before while the fork is not active, without reading the account", async () => {
        forkAt(null)
        expect(await handleIdentityRequest(request(A), A)).toEqual({ success: true, message: "ZK commitment accepted" })
        expect(identities).not.toHaveBeenCalled()
    })
})
