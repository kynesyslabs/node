import { expect, it } from "bun:test"
import { execFileSync } from "node:child_process"
import { join } from "node:path"

it("runs the RapidAPI configuration and Twitter request regressions in CI", () => {
    const files = execFileSync("bash", [join(import.meta.dir, "test-consensus.sh"), "--list"], {
        encoding: "utf8",
    }).trim().split("\n")

    expect(files).toContain("src/config/loader.rapidApi.test.ts")
    expect(files).toContain("src/libs/identity/tools/twitter.request.test.ts")
})

it("runs the cross-chain dispatcher tests in CI", () => {
    const files = execFileSync("bash", [join(import.meta.dir, "test-consensus.sh"), "--list"], {
        encoding: "utf8",
    }).trim().split("\n")

    expect(files).toContain("src/features/multichain/XMDispatcher.test.ts")
})

it("runs the cross-chain identity network admission tests in CI", () => {
    const files = execFileSync("bash", [join(import.meta.dir, "test-consensus.sh"), "--list"], {
        encoding: "utf8",
    }).trim().split("\n")

    expect(files).toContain("src/libs/blockchain/gcr/gcr_routines/identityManager.xmNetwork.test.ts")
})

it("runs the staking admission, lane and intake budget tests in CI", () => {
    const files = execFileSync("bash", [join(import.meta.dir, "test-consensus.sh"), "--list"], {
        encoding: "utf8",
    }).trim().split("\n")

    for (const expected of [
        "src/libs/blockchain/routines/validateTransaction.gasless.test.ts",
        "tests/staking/seatAdmission.test.ts",
        "tests/staking/seatHolderChallenge.test.ts",
        "tests/staking/solanaRpc.test.ts",
        "tests/staking/solanaProof.test.ts",
        "tests/staking/seedNft.test.ts",
        "tests/staking/proofSubmit.test.ts",
        "src/libs/omniprotocol/protocol/handlers/identityConfirmLimit.test.ts",
    ]) {
        expect(files).toContain(expected)
    }
})

it("runs the block reader budget and queue tests in CI", () => {
    const files = execFileSync("bash", [join(import.meta.dir, "test-consensus.sh"), "--list"], {
        encoding: "utf8",
    }).trim().split("\n")

    expect(files).toContain("src/libs/network/handlers/blockHandlers.test.ts")
})
