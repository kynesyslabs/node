import { describe, expect, it } from "bun:test"
import { join } from "node:path"
import { isLoadableL2psUid, L2PS_UID_MAX_LENGTH } from "@/libs/l2ps/settlement/encoding"

// Runs only the UID check of l2ps-create-subnet.sh: the script refuses with
// exit 2 before it writes anything, and an accepted UID goes on to the RPC
// list, so a stub that stops there is enough.
const script = await Bun.file(join(import.meta.dir, "l2ps-create-subnet.sh")).text()
const check = script.slice(
    script.lastIndexOf('if [[ -z "$UID_VAL" ]]; then\n'),
    script.indexOf("if [[ ${#RPCS[@]}"),
)

function scriptAccepts(uid: string): boolean {
    const r = Bun.spawnSync(["bash", "-c", `UID_VAL="$1"\n${check}\nexit 0`, "uid-check", uid])
    return r.exitCode === 0
}

describe("l2ps-create-subnet.sh UID rule", () => {
    it("finds the check in the script", () => {
        expect(check).toContain("UID_VAL")
        expect(check).toContain("exit 2")
    })

    const samples = [
        "my.net", "../x", "a/b", "", "space here", "ünï",
        "testnet_l2ps_002", "A-b_9", "x".repeat(L2PS_UID_MAX_LENGTH), "x".repeat(L2PS_UID_MAX_LENGTH + 1), "x".repeat(65),
    ]
    for (const uid of samples) {
        it(`agrees with the node on ${JSON.stringify(uid.length > 20 ? `${uid.length} chars` : uid)}`, () => {
            expect(scriptAccepts(uid)).toBe(isLoadableL2psUid(uid))
        })
    }
})
