import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { SHARD_SIZE_MAX, SHARD_SIZE_MIN } from "src/libs/consensus/genesisShardSize"
import { quorumThreshold } from "src/libs/consensus/v2/quorum"
import { DEFAULT_FORK_CONFIG } from "src/forks/forkConfig"
import { genesisScheduleProblems } from "src/libs/blockchain/genesis/genesisPin"

// `--env-from env` keeps docker out of it: the doctor reads the process
// environment we pass, over a .env this checkout may hold.
const repo = path.resolve(import.meta.dir, "..")
const doctor = path.join(repo, "scripts/node-doctor")
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "node-doctor-"))
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

// The doctor's own list, so optional sheet lines (the genesis pins, once
// filled in) are not mistaken for required ones.
function requiredKeys(): string[] {
    const script = fs.readFileSync(path.join(repo, "scripts/node-doctor"), "utf8")
    const m = /^SHEET_REQUIRED_KEYS=\(([^)]*)\)/m.exec(script)
    if (!m) throw new Error("SHEET_REQUIRED_KEYS not found in scripts/node-doctor")
    return m[1].split(/\s+/).filter(Boolean)
}

function readSheet(file: string): Record<string, string> {
    const values: Record<string, string> = {}
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
        const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line)
        if (m) values[m[1]] = m[2].trim()
    }
    return values
}

const seatSignature = "2iZWLe41z2pdLeRrx3rCnW5d9aTW9TQwRNxzA1RvnyomCALAujfLCFp7KL2rYhLT8TfThwGWJ3pWxUJmA3MS4LSm"
const seatResult = { slot: 370485348, transaction: { signatures: [seatSignature] }, meta: {} }
const reply = (result: unknown, id: unknown = 1) => JSON.stringify({ jsonrpc: "2.0", id, result })

// Keep the GitHub and Solana checks off the network.
const offline = path.join(tmp, "offline")
fs.mkdirSync(offline)
fs.writeFileSync(path.join(offline, "curl"), `#!/bin/sh
cat >/dev/null
case "$*" in
    *getTransaction*) printf '%s200' '${reply(seatResult)}' ;;
    *) printf '\\n200' ;;
esac
`)
fs.chmodSync(path.join(offline, "curl"), 0o755)

function run(env: Record<string, string>, ...args: string[]) {
    const r = spawnSync(
        "bash",
        [doctor, "--production", "--env-from", "env", ...args],
        {
            encoding: "utf8",
            env: { PATH: `${offline}:${process.env.PATH ?? ""}`, HOME: tmp, ...env },
            timeout: 60_000,
        },
    )
    return { status: r.status, lines: r.stdout.split("\n") }
}

function writeSheet(name: string, body: string): string {
    const file = path.join(tmp, name)
    fs.writeFileSync(file, body)
    return file
}

const line = (lines: string[], key: string) =>
    lines.find(l => l.startsWith(`PASS ${key}:`) || l.startsWith(`FAIL ${key}:`))

it("runs the production debug assertion guard test in the consensus suite", () => {
    const suite = fs.readFileSync(path.join(repo, "scripts/test-consensus.sh"), "utf8")
    expect(/^\s*src\/config\/loader\.debugAssertions\.test\.ts$/m.test(suite)).toBe(true)
})

it("lists debug assertions in the install guide's production doctor checklist", () => {
    const guide = fs.readFileSync(path.join(repo, "INSTALL.md"), "utf8")
    const checklist = guide.match(/^A validator never leaves these enabled in `.env`:.*$/m)?.[0]
    expect(checklist).toContain("DEBUG_ASSERTIONS_ENABLED")
})

it("lists every production doctor unset check in both operator checklists", () => {
    const script = fs.readFileSync(doctor, "utf8")
    const keys = [...script.matchAll(/^\s*check_unset ([A-Z_]+) /gm)].map(m => m[1])
    expect(keys.length).toBeGreaterThan(0)

    const install = fs.readFileSync(path.join(repo, "INSTALL.md"), "utf8")
    const installList = install.match(/^A validator never leaves these enabled in `.env`:.*$/m)?.[0]
    const parameters = fs.readFileSync(path.join(repo, "docs/mainnet/parameters.md"), "utf8")
    const mainnetList = parameters.split("### Must stay disabled\n")[1]?.split("\n### ")[0]
    for (const key of keys) {
        expect(installList).toContain(`\`${key}\``)
        expect(mainnetList).toContain(`\`${key}\``)
    }
})

describe("node-doctor --production against the parameter sheet", () => {
    it("passes every published value when the node runs exactly the sheet", () => {
        const sheet = readSheet(path.join(repo, "docs/mainnet/parameters.env"))
        expect(Object.keys(sheet).length).toBeGreaterThan(0)
        const { lines } = run(sheet)
        expect(lines.some(l => l.startsWith("PASS Solana seat-proof history:"))).toBe(true)
        for (const key of Object.keys(sheet)) {
            expect([key, line(lines, key)?.slice(0, 4)]).toEqual([key, "PASS"])
        }
    }, 60_000)

    it("fails a value that differs from the sheet and one that is not set", () => {
        const sheet = writeSheet(
            "differs.env",
            "# comment\nDOCTOR_TEST_FEE=1\nDOCTOR_TEST_UNSET_KEY=5\n",
        )
        const { status, lines } = run({ DOCTOR_TEST_FEE: "2" }, "--parameters", sheet)
        expect(status).toBe(1)
        expect(line(lines, "DOCTOR_TEST_FEE")).toStartWith("FAIL DOCTOR_TEST_FEE: is '2', the sheet says 1")
        expect(line(lines, "DOCTOR_TEST_UNSET_KEY")).toStartWith("FAIL DOCTOR_TEST_UNSET_KEY: not set")
    }, 60_000)

    it("does not take a spelling the node also accepts for the sheet's value", () => {
        const sheet = writeSheet("prod.env", "PROD=true\n")
        const { lines } = run({ PROD: "1" }, "--parameters", sheet)
        expect(line(lines, "PROD")).toStartWith("FAIL PROD: is '1'")
    }, 60_000)

    it("refuses debug assertions in the effective production environment", () => {
        for (const value of ["true", "1"]) {
            const { status, lines } = run({ DEBUG_ASSERTIONS_ENABLED: value })
            expect(status).toBe(1)
            expect(line(lines, "DEBUG_ASSERTIONS_ENABLED")).toStartWith(
                "FAIL DEBUG_ASSERTIONS_ENABLED: is set",
            )
        }
    }, 120_000)

    it("compares a published genesis pin, case and 0x aside", () => {
        const pin = "ab".repeat(32)
        const sheet = writeSheet("pin.env", `EXPECTED_GENESIS_HASH=0x${pin}\n`)
        const same = run({ EXPECTED_GENESIS_HASH: pin.toUpperCase() }, "--parameters", sheet)
        expect(line(same.lines, "EXPECTED_GENESIS_HASH")).toBe("PASS EXPECTED_GENESIS_HASH: set")
        const other = run({ EXPECTED_GENESIS_HASH: "cd".repeat(32) }, "--parameters", sheet)
        expect(line(other.lines, "EXPECTED_GENESIS_HASH")).toStartWith("FAIL EXPECTED_GENESIS_HASH: is cd")
    }, 60_000)

    it("fails a sheet line it cannot read and a key the sheet repeats", () => {
        const published = fs.readFileSync(path.join(repo, "docs/mainnet/parameters.env"), "utf8")
        const sheet = writeSheet(
            "malformed.env",
            published.replace(/^PROD=true$/m, "PROD =true") + "NETWORK_FEE=2\n",
        )
        const { status, lines } = run(readSheet(path.join(repo, "docs/mainnet/parameters.env")), "--parameters", sheet)
        expect(status).toBe(1)
        expect(lines).toContain(`FAIL parameter sheet: ${sheet} line ${published.split("\n").findIndex(l => l === "PROD=true") + 1} is not KEY=value: PROD =true`)
        expect(lines.some(l => l.startsWith("FAIL parameter sheet:") && l.endsWith("sets NETWORK_FEE again"))).toBe(true)
        expect(lines).toContain(`FAIL parameter sheet: ${sheet} has no PROD= line`)
    }, 60_000)

    it("requires every published key and nothing beyond them", () => {
        const published = readSheet(path.join(repo, "docs/mainnet/parameters.env"))
        const required = requiredKeys()
        expect(required.filter(k => !(k in published))).toEqual([])
        const full = run(published)
        expect(full.lines.filter(l => l.startsWith("FAIL parameter sheet:"))).toEqual([])
        const partial = run({ PROD: "true" }, "--parameters", writeSheet("partial.env", "PROD=true\n"))
        expect(partial.status).toBe(1)
        for (const key of required.filter(k => k !== "PROD")) {
            expect(partial.lines).toContain(`FAIL parameter sheet: ${path.join(tmp, "partial.env")} has no ${key}= line`)
        }
    }, 60_000)

    it("accepts the genesis pins once they are filled in", () => {
        const text = fs.readFileSync(path.join(repo, "docs/mainnet/parameters.env"), "utf8")
        const pinned = text.replace(/^# (EXPECTED_GENESIS(?:_BLOCK)?_HASH)=$/gm, "$1=0xabc")
        expect(pinned).not.toBe(text)
        const sheet = writeSheet("pinned.env", pinned)
        const { lines } = run(readSheet(sheet), "--parameters", sheet)
        expect(lines.filter(l => l.startsWith("FAIL parameter sheet:"))).toEqual([])
    }, 60_000)

    it("fails a sheet line with no value", () => {
        const text = fs.readFileSync(path.join(repo, "docs/mainnet/parameters.env"), "utf8")
        const sheet = writeSheet("empty.env", text.replace(/^PROD=true$/m, "PROD="))
        const n = text.split("\n").findIndex(l => l === "PROD=true") + 1
        const { status, lines } = run(readSheet(path.join(repo, "docs/mainnet/parameters.env")), "--parameters", sheet)
        expect(status).toBe(1)
        expect(lines).toContain(`FAIL parameter sheet: ${sheet} line ${n} gives PROD no value`)
    }, 60_000)

    it("fails when the sheet is missing", () => {
        const { status, lines } = run({}, "--parameters", path.join(tmp, "nope.env"))
        expect(status).toBe(1)
        expect(lines.some(l => l.startsWith("FAIL parameter sheet:"))).toBe(true)
    }, 60_000)
})

describe("node-doctor --production web2 identity credentials", () => {
    const credentials = {
        GITHUB_TOKEN: "ghp_test",
        DISCORD_BOT_TOKEN: "discord-test",
        RAPID_API_KEY: "rapid-key",
        RAPID_API_HOST: "twitter-api.example.com",
    }

    it("passes when every provider credential is set, without printing it", () => {
        const { lines } = run(credentials)
        for (const key of Object.keys(credentials)) {
            expect(line(lines, key)).toBe(`PASS ${key}: set`)
        }
        expect(lines.some(l => l.includes("ghp_test"))).toBe(false)
    }, 60_000)

    it("asks the test's curl about the token, not GitHub", () => {
        const { lines } = run(credentials)
        expect(lines).toContain("PASS GitHub token: accepted by GitHub")
    }, 60_000)

    it("fails missing provider credentials while accepting the default RapidAPI host", () => {
        const { status, lines } = run({
            GITHUB_TOKEN: "",
            DISCORD_BOT_TOKEN: "  ",
            RAPID_API_KEY: "rapid-key",
        })
        expect(status).toBe(1)
        expect(line(lines, "GITHUB_TOKEN")).toStartWith("FAIL GITHUB_TOKEN: empty: this node would refuse every GitHub identity link")
        expect(line(lines, "DISCORD_BOT_TOKEN")).toStartWith("FAIL DISCORD_BOT_TOKEN: empty: this node would refuse every Discord identity link")
        expect(line(lines, "RAPID_API_KEY")).toBe("PASS RAPID_API_KEY: set")
        expect(line(lines, "RAPID_API_HOST")).toBe("PASS RAPID_API_HOST: empty: using Twitter API45 default (twitter-api45.p.rapidapi.com)")
    }, 60_000)

    it("uses the default for an explicitly empty RapidAPI host while requiring its key", () => {
        const { lines } = run({ ...credentials, RAPID_API_HOST: "", RAPID_API_KEY: "" })
        expect(line(lines, "RAPID_API_HOST")).toBe("PASS RAPID_API_HOST: empty: using Twitter API45 default (twitter-api45.p.rapidapi.com)")
        expect(line(lines, "RAPID_API_KEY")).toStartWith("FAIL RAPID_API_KEY: empty:")
    }, 60_000)

    it("fails a whitespace-only RapidAPI host", () => {
        const { status, lines } = run({ ...credentials, RAPID_API_HOST: " \t " })
        expect(status).toBe(1)
        expect(line(lines, "RAPID_API_HOST")).toBe("FAIL RAPID_API_HOST: RAPID_API_HOST is whitespace only; the node will not fall back to the default for it")
    }, 60_000)
})

const BASH = Bun.which("bash") as string
const GREP = Bun.which("grep") as string

let bin: string

/** Puts a fake command on the PATH the check sees, printing `output`. */
function fakeCommand(name: string, output: string): void {
    const file = path.join(bin, name)
    fs.writeFileSync(file, `#!${BASH}\nprintf '%s\\n' ${JSON.stringify(output)}\n`)
    fs.chmodSync(file, 0o755)
}

/** Runs one production check with only the fake commands (and grep) on PATH. */
function runCheck(check: string): { line: string; fails: number; warns: number } {
    const run = Bun.spawnSync(
        [BASH, "-c", `source "${doctor}"; ${check}; echo "fails=$PROD_FAILS warns=$PROD_WARNS"`],
        { env: { PATH: bin } },
    )
    const lines = run.stdout.toString().trim().split("\n")
    const counts = /fails=(\d+) warns=(\d+)/.exec(lines.at(-1) ?? "")
    return {
        line: lines[0],
        fails: Number(counts?.[1]),
        warns: Number(counts?.[2]),
    }
}

describe("node-doctor checks against fake commands", () => {
    beforeEach(() => {
        bin = fs.mkdtempSync(path.join(os.tmpdir(), "node-doctor-"))
        fs.symlinkSync(GREP, path.join(bin, "grep"))
    })

    afterEach(() => {
        fs.rmSync(bin, { recursive: true, force: true })
    })

    describe("node-doctor --production published notary", () => {
        const TR = Bun.which("tr") as string
        /** A docker whose `ps` lists these name/image/ports rows. */
        function fakeDocker(rows: string[][]): void {
            const file = path.join(bin, "docker")
            const body = rows.map(r => r.join("\t")).join("\n")
            fs.writeFileSync(file, `#!${BASH}\nwhile IFS= read -r row; do printf '%s\\n' "$row"; done <<'ROWS'\n${body}\nROWS\n`)
            fs.chmodSync(file, 0o755)
            fs.symlinkSync(TR, path.join(bin, "tr"))
        }
        const NOTARY = "ghcr.io/tlsnotary/tlsn/notary-server:v0.1.0-alpha.12"

        it("fails a notary published on every interface", () => {
            fakeDocker([
                ["demos-node", "demos:rc", "0.0.0.0:53550->53550/tcp"],
                ["tlsn-notary-7047", NOTARY, "0.0.0.0:7047->7047/tcp, :::7047->7047/tcp"],
            ])
            const result = runCheck("check_published_notary")
            expect(result.line).toStartWith("FAIL TLSNotary notary: published beyond loopback: tlsn-notary-7047")
            expect(result.fails).toBe(1)
        })

        it("passes a notary on loopback only, and hosts without one", () => {
            fakeDocker([["tlsn-notary-7047", NOTARY, "127.0.0.1:7047->7047/tcp"]])
            expect(runCheck("check_published_notary")).toEqual({
                line: "PASS TLSNotary notary: no notary-server container is published beyond loopback",
                fails: 0,
                warns: 0,
            })
            fs.rmSync(path.join(bin, "docker"))
            fs.rmSync(path.join(bin, "tr"))
            fakeDocker([["demos-node", "demos:rc", "0.0.0.0:53550->53550/tcp"]])
            expect(runCheck("check_published_notary").fails).toBe(0)
        })
    })

    describe("node-doctor --production peer addresses", () => {
        const GATEWAY = "010011AC" // 172.17.0.1
        const PUBLIC = "08080808"
        /** A docker with these security options and one node holding these peer connections. */
        function fakeDocker(security: string, peers: string[]): void {
            const rows = peers.map((ip, i) => `${i}: 020011AC:D517 ${ip}:C350 01 0:0`).join("\n")
            fs.writeFileSync(
                path.join(bin, "docker"),
                `#!${BASH}\ncase "$*" in\ninfo*) echo '${security}' ;;\nps*) echo demos-node ;;\n*printenv*) echo 54551 ;;\n*/proc/net/tcp*) echo '${rows}' ;;\nesac\n`,
            )
            fs.chmodSync(path.join(bin, "docker"), 0o755)
            fs.symlinkSync(Bun.which("awk") as string, path.join(bin, "awk"))
        }

        it("fails rootless Docker", () => {
            fakeDocker("[name=seccomp,profile=builtin name=rootless name=cgroupns]", [])
            const result = runCheck("check_peer_addresses")
            expect(result.line).toStartWith("FAIL peer addresses: Docker is rootless")
            expect(result.fails).toBe(1)
        })

        it("fails a node whose peers all arrive from one private address", () => {
            fakeDocker("[name=seccomp,profile=builtin]", [GATEWAY, GATEWAY, `0000000000000000FFFF0000${GATEWAY}`])
            const result = runCheck("check_peer_addresses")
            expect(result.line).toStartWith("FAIL peer addresses: demos-node: all 3 peer connections come from 172.17.0.1")
            expect(result.fails).toBe(1)
        })

        it("passes when peers keep their own addresses", () => {
            for (const peers of [[GATEWAY, GATEWAY, PUBLIC], [PUBLIC, PUBLIC, PUBLIC], [GATEWAY]]) {
                fakeDocker("[name=seccomp,profile=builtin]", peers)
                expect(runCheck("check_peer_addresses").line).toStartWith("PASS peer addresses")
                fs.rmSync(path.join(bin, "awk"))
            }
        })
    })

    describe("node-doctor --production clock sync", () => {
        it("passes when timedatectl reports NTPSynchronized=yes", () => {
            fakeCommand("timedatectl", "yes")
            expect(runCheck("check_clock_sync")).toEqual({
                line: "PASS clock sync: timedatectl NTPSynchronized=yes",
                fails: 0,
                warns: 0,
            })
        })

        it("fails when timedatectl reports the clock is not synchronised", () => {
            fakeCommand("timedatectl", "no")
            const result = runCheck("check_clock_sync")
            expect(result.line).toStartWith("FAIL clock sync:")
            expect(result.line).toContain("NTPSynchronized=no")
            expect(result.fails).toBe(1)
        })

        it("passes on chrony when timedatectl says no", () => {
            fakeCommand("timedatectl", "no")
            fakeCommand("chronyc", "Leap status     : Normal")
            expect(runCheck("check_clock_sync").line).toBe(
                "PASS clock sync: chronyc tracking: Leap status Normal",
            )
        })

        it("fails when chrony is installed but not synchronised", () => {
            fakeCommand("chronyc", "Leap status     : Not synchronised")
            expect(runCheck("check_clock_sync").fails).toBe(1)
        })

        it("skips with a warning when neither timedatectl nor chronyc exists", () => {
            const result = runCheck("check_clock_sync")
            expect(result.line).toStartWith("WARN clock sync: skipped")
            expect(result).toMatchObject({ fails: 0, warns: 1 })
        })
    })

    describe("node-doctor --production env files", () => {
        it("passes a checkout with only .env", () => {
            fs.writeFileSync(path.join(bin, ".env"), "PROD=true\n")
            expect(runCheck(`cd "${bin}"; check_extra_env_files`)).toEqual({
                line: "PASS env files: only .env",
                fails: 0,
                warns: 0,
            })
        })

        it("fails when bun would load another env file over .env", () => {
            fs.writeFileSync(path.join(bin, ".env.local"), "NETWORK_FEE=2\n")
            fs.writeFileSync(path.join(bin, ".env.production"), "PROD=false\n")
            const result = runCheck(`cd "${bin}"; check_extra_env_files`)
            expect(result.line).toStartWith("FAIL env files: .env.local .env.production present")
            expect(result.fails).toBe(1)
        })
    })

    describe("node-doctor --production Solana seat-proof history", () => {
        beforeEach(() => fs.symlinkSync(PYTHON3, path.join(bin, "python3")))

        function history(rpcs: string, rpc = "", key = "", compose = false) {
            fs.writeFileSync(path.join(bin, "curl"), `#!${BASH}
echo "$*" >> "${bin}/args"
IFS= read -r config
echo "$config" >&2
echo "$config" >> "${bin}/urls"
case "$*" in
    *getFirstAvailableBlock*) echo '{"result":0}'; exit ;;
    *getTransaction*) ;;
    *) exit 1 ;;
esac
case "$config" in
    *pruned*) echo '${reply(null)}' ;;
    *disabled*) echo '{"id":1,"error":{"code":-32011}}' ;;
    *wrongerror*) echo '{"id":2,"error":{"code":-32011}}' ;;
    *empty*) echo '${reply({})}' ;;
    *boolean*) echo '${reply(true)}' ;;
    *wrongid*) echo '${reply(seatResult, 2)}' ;;
    *boolid*) echo '${reply(seatResult, true)}' ;;
    *wrongnull*) echo '${reply(null, 2)}' ;;
    *wrongslot*) echo '${reply({ ...seatResult, slot: 370502223 })}' ;;
    *wrongsig*) echo '${reply({ ...seatResult, transaction: { signatures: ["wrong", seatSignature] } })}' ;;
    *nosig*) echo '${reply({ ...seatResult, transaction: { signatures: [] } })}' ;;
    *badmeta*) echo '${reply({ ...seatResult, meta: [] })}' ;;
    *proxy*) exit 5 ;;
    *connect*) exit 7 ;;
    *error*) echo '{"error":{"code":-1}}' ;;
    *timeout*) exit 28 ;;
    *offline*) exit 6 ;;
    *429*|*503*) exit 22 ;;
    *tls*) exit 60 ;;
    *oversize*) printf '%1048576s{"result":{}}' '' ;;
    *limit*) exit 63 ;;
    *broken*) echo 'not json' ;;
    *missing*) echo '{}' ;;
    *) echo '${reply(seatResult)}' ;;
esac
printf 200
`, { mode: 0o755 })
            for (const log of ["args", "urls"]) fs.writeFileSync(path.join(bin, log), "")
            const run = Bun.spawnSync([BASH, "-c",
                `source "${doctor}"; load_node_env; COMPOSE_CONFIG_JSON="${compose ? "{}" : ""}"; check_solana_history; echo "$PROD_FAILS $PROD_WARNS"`],
                { cwd: bin, env: { PATH: bin, PYTHONPATH: bin, VALIDATOR_SOLANA_RPCS: rpcs, SOLANA_RPC: rpc, HELIUS_API_KEY: key } })
            const read = (name: string) => fs.readFileSync(path.join(bin, name), "utf8")
            const urls = read("urls").trim().split("\n").filter(Boolean).map(line => JSON.parse(line.slice(6)))
            expect(run.stderr.toString()).toBe("")
            const args = read("args")
            expect(args).not.toContain("secret")
            expect(run.stdout.toString()).not.toContain("secret")
            return { output: run.stdout.toString().trim(), urls, args }
        }

        it("uses the node defaults in order for an empty list", () => {
            const source = fs.readFileSync(path.join(repo, "src/features/staking/solanaRpc.ts"), "utf8")
            const main = /const PUBLIC_SOLANA_RPC = ("[^"]+")/.exec(source)![1]
            const defaults = /const DEFAULT_PUBLIC_SOLANA_RPCS[^=]*= \[([^\]]+)\]/.exec(source)![1]
                .replace("PUBLIC_SOLANA_RPC", main).split(",").map(s => s.trim()).filter(Boolean)
                .map(s => JSON.parse(s))
            const { output, urls } = history(" , , ")
            expect(urls.sort()).toEqual([...defaults].sort())
            expect(output).toStartWith("PASS Solana seat-proof history: 4 hosts with seat-proof history")
            expect(output).toContain(defaults.map(url => new URL(url).hostname + " (available)").join(", "))
            expect(output).toEndWith("0 0")
        })

        it("pins the allowlist used to find the oldest transaction", () => {
            // Changing the allowlist requires re-deriving the oldest transaction across all mints.
            const dir = path.join(repo, "src/features/staking")
            const mint = "4jCLdgAGA5ra1wGcrNrqqCby5fVEpW8PvvdXCNJWErjP"
            expect(JSON.parse(fs.readFileSync(path.join(dir, "nft-allowlist.json"), "utf8")).mints).toContain(mint)
            const source = fs.readFileSync(path.join(dir, "nftAllowlist.ts"), "utf8")
            expect(/NFT_ALLOWLIST_SHA256\s*=\s*"([^"]+)"/.exec(source)?.[1]).toBe(
                "acab79f01552cec235c9532ef64de1d9da65cce7a4274c3a4f3474dc6119ef9f",
            )
            expect(fs.readFileSync(doctor, "utf8")).toContain(mint)
        })

        it("reads exactly the endpoint sources used by resolveSolanaEndpoints", () => {
            const source = fs.readFileSync(path.join(repo, "src/features/staking/solanaRpc.ts"), "utf8")
            const body = source.split("function resolveSolanaEndpoints()")[1].split("\n}")[0]
            const fields = [...new Set([...body.matchAll(/identity\.(\w+)/g)].map(m => m[1]))]
            const check = fs.readFileSync(doctor, "utf8").split("check_solana_history() {")[1].split("\n}")[0]
            const keys = [...check.matchAll(/node_env (\w+)/g)].map(m => m[1])
            expect(fields.sort()).toEqual(["heliusApiKey", "solanaRpc", "validatorSolanaRpcs"])
            expect(keys.sort()).toEqual(["HELIUS_API_KEY", "SOLANA_RPC", "VALIDATOR_SOLANA_RPCS"])
        })

        it.each([
            ["disabled", "FAIL", "pruned"],
            ["429", "WARN", "unknown"],
            ["429body", "WARN", "unknown"],
            ["503", "WARN", "unknown"],
            ["503body", "WARN", "unknown"],
            ["redirect", "WARN", "available"],
            ["loop", "WARN", "unknown"],
        ])("probes /%s with real curl", async (route, verdict, status) => {
            fs.symlinkSync(Bun.which("curl")!, path.join(bin, "curl"))
            let loopRequests = 0
            const server = Bun.serve({
                hostname: "127.0.0.1",
                port: 0,
                fetch(req) {
                    const route = new URL(req.url).pathname
                    if (route === "/loop") {
                        loopRequests++
                        return Response.redirect(req.url, 307)
                    }
                    if (route === "/redirect") {
                        return Response.redirect(new URL("/ok", req.url).href, 307)
                    }
                    if (route === "/ok" && req.method === "POST") return new Response(reply(seatResult))
                    if (route === "/disabled") {
                        return Response.json({ id: 1, error: { code: -32011 } }, { status: 400 })
                    }
                    const status = Number(route.slice(1, 4))
                    return new Response(route.endsWith("body") ? reply(seatResult) : null, { status })
                },
            })
            try {
                const proc = Bun.spawn([BASH, "-c", `source "${doctor}"; load_node_env; check_solana_history`], {
                    cwd: bin,
                    env: {
                        PATH: bin,
                        NO_PROXY: "*",
                        VALIDATOR_SOLANA_RPCS: `http://localhost:${server.port}/ok,http://127.0.0.1:${server.port}/${route}`,
                    },
                })
                const output = await new Response(proc.stdout).text()
                expect(output).toStartWith(verdict + " ")
                expect(output).toContain(`127.0.0.1 (${status})`)
                if (route === "loop") expect(loopRequests).toBe(4)
            } finally {
                server.stop(true)
            }
        })

        it("uses hexadecimal mapped IPv6 keys even with Python 3.13 dotted output", () => {
            fs.writeFileSync(path.join(bin, "sitecustomize.py"), `
import ipaddress
original = ipaddress.IPv6Address.__str__
def mapped(address):
    return "::ffff:" + str(address.ipv4_mapped) if address.ipv4_mapped else original(address)
ipaddress.IPv6Address.__str__ = mapped
`)
            const { output, urls } = history("http://[::ffff:127.0.0.1],http://[::ffff:7f00:1]")
            expect(output).toContain("[::ffff:7f00:1] (available)")
            expect(urls).toEqual(["http://[::ffff:127.0.0.1]"])
        })

        it("trims JS whitespace including BOM on both RPC lists", () => {
            const { urls } = history("\uFEFFhttps://b\uFEFF, \uFEFF ", "\uFEFFhttps://a\uFEFF")
            expect(urls.sort()).toEqual(["https://a", "https://b"])
        })

        it("skips host loopback only for compose", () => {
            const list = "http://localhost.,http://127.2.3.4,http://[::1],https://a,https://b"
            expect(history(list).output).toStartWith("PASS ")
            const { output, urls } = history(list, "", "", true)
            expect(output).toStartWith("WARN ")
            expect(output).toContain("localhost (unknown), 127.2.3.4 (unknown), [::1] (unknown)")
            expect(output).toContain("the node container cannot reach the host's loopback")
            expect(urls.sort()).toEqual(["https://a", "https://b"])
        })

        it("requests the first seat NFT transaction with time and size limits", () => {
            const { args } = history("https://a")
            for (const call of args.trim().split("\n")) {
                expect(call).toContain("--max-time 5")
                expect(call).toContain("--max-filesize 1048576")
                expect(call).toContain("--proto =http,https")
                expect(call).toContain("--proto-redir =http,https")
                const request = JSON.parse(call.split("--data ")[1].split(" --config")[0])
                expect(request.id).toBe(1)
                expect(request.method).toBe("getTransaction")
                expect(request.params).toEqual([
                    seatSignature,
                    { maxSupportedTransactionVersion: 0 },
                ])
            }
        })

        it("documents where the Docker probe runs", () => {
            const install = fs.readFileSync(path.join(repo, "INSTALL.md"), "utf8")
            expect(install).toContain("The Solana seat-proof history check runs from the host, even with Docker")
            expect(install).toContain("first available block and can disagree")
            expect(install).toContain("first seat NFT (October 2025)")
        })

        it("keeps the first URL per host, adds Helius and hides all query strings", () => {
            const { output, urls } = history("https://a:9000, https://mainnet.helius-rpc.com/other",
                " https://A.:8080/?secret=1, https://a/pruned, ", " secret-key ")
            expect(urls.sort()).toEqual(["https://A.:8080/?secret=1", "https://mainnet.helius-rpc.com/?api-key=secret-key"])
            expect(output).toStartWith("WARN Solana seat-proof history: 2 hosts with seat-proof history: a (available), mainnet.helius-rpc.com (available)")
            expect(output).toEndWith("0 1")
        })

        it("fails when definite answers rule out two hosts with seat-proof history", () => {
            const { output } = history("https://ok,https://older/pruned,https://pruned")
            expect(output).toStartWith("FAIL Solana seat-proof history: 1 host with seat-proof history:")
            expect(output).toContain("older (pruned), pruned (pruned)")
            expect(output).toContain("three or more hosts with seat-proof history")
            expect(output).toContain("VALIDATOR_SOLANA_RPCS")
            expect(output).toContain("docs/mainnet/parameters.env")
            expect(output).toEndWith("1 0")
        })

        for (const [hosts, verdict, counts] of [
            ["a,b,empty,boolean,wrongslot,wrongsig,nosig,badmeta,wrongid,boolid,wrongnull,wrongerror", "WARN", "0 1"],
            ["timeout", "FAIL", "1 0"],
            ["ok,timeout1,timeout2", "WARN", "0 1"],
            ["ok,http429,http503", "WARN", "0 1"],
            ["a,b,c,timeout", "PASS", "0 0"],
            ["pruned1,pruned2,timeout", "FAIL", "1 0"],
            ["ok,oversize,limit,error,broken,missing,tls", "WARN", "0 1"],
        ]) {
            it(hosts + " gives " + verdict + " and names unknown hosts", () => {
                const names = hosts.split(",")
                const { output } = history(names.map(h => "https://" + h).join(","))
                expect(output).toStartWith(verdict + " Solana seat-proof history:")
                for (const name of names.filter(h => !/^(a|b|c|ok|pruned\d)$/.test(h))) {
                    expect(output).toContain(name + " (unknown)")
                }
                expect(output).toContain("re-run")
                expect(output).toEndWith(counts)
            })
        }

        it.each(["https://ok,https://disabled", "https://disabled,https://disabled2"])("fails on disabled history for %s", rpcs => {
            const { output } = history(rpcs)
            expect(output).toStartWith("FAIL ")
            expect(output).toContain("disabled (pruned)")
            expect(output).not.toContain("outbound network")
        })

        it.each(["wss://x", "htps://x", "HTTPS://x", "https:/x", "https:x", "https:\\\\x", "https://"])(
            "fails when the client refuses %s alongside three working hosts", url => {
                const { output, urls } = history("https://a,https://b,https://c," + url)
                expect(urls).toHaveLength(3)
                expect(output).toStartWith("FAIL ")
                const host = url === "https://" ? "invalid-url" : "x"
                expect(output).toContain(`the node's Solana client refuses ${host} URL; every Solana check that needs agreement will fail`)
            }
        )

        it.each([
            ["https://my host.example", "invalid-url"],
            ["https://a%00b.example", "invalid-url"],
            ["https://a%7Fb.example", "invalid-url"],
            ["https://a%25b.example", "invalid-url"],
            ["https://bad:0", "bad"],
            ["https://bad:65536", "bad"],
            ["https://256.0.0.1", "invalid-url"],
        ])("reports only the unreachable endpoint for %s", (url, host) => {
            const { output, urls } = history("https://a,https://b,https://c," + url)
            expect(urls).toHaveLength(3)
            expect(output).toStartWith("FAIL ")
            expect(output).toContain(`the node cannot reach ${host} at this URL`)
            expect(output).not.toContain("agreement will fail")
        })

        it("keeps the host checks compatible with Python 3.6", () => {
            const script = fs.readFileSync(doctor, "utf8")
            const check = script.slice(script.indexOf("check_solana_history()"), script.indexOf("check_genesis_pin()"))
            expect(check).toContain("def domain_key")
            expect(check).not.toContain(".isascii(")
        })

        it.each(["https://a,https://b", "https://a,https://b,https://timeout"])(
            "explains the warning with two confirmed hosts in %s", rpcs => {
                const { output } = history(rpcs)
                expect(output).toStartWith("WARN ")
                expect(output).toContain("fewer than three confirmed hosts; set VALIDATOR_SOLANA_RPCS to three or more hosts with seat-proof history (see docs/mainnet/parameters.env)")
            }
        )

        it("leaves uncertain Unicode host mappings inconclusive", () => {
            const { output, urls } = history("https://a,https://b,https://ａ.example")
            expect(output).toStartWith("WARN ")
            expect(output).toContain("unknown-host (unknown)")
            expect(urls.sort()).toEqual(["https://a", "https://b"])
        })

        it("counts IPv4 aliases as one answer", () => {
            expect(history("http://127.0.0.1,http://0x7f000001,http://0177.0.0.1").output).toStartWith("FAIL ")
        })

        for (const [rpc, key, rpcs] of [
            ["", "", ""],
            [" https://A.:8080/x,https://a/y ", " secret ", "https://mainnet.helius-rpc.com,https://b"],
            ["http://127.0.0.1:0/", "", "http://127.0.0.1:18899/available,http://127.0.0.2:18899/available,http://127.0.0.3:18899/available"],
            ["wss://A.,https:\\\\B/path,https://c/path\tbad", "", "https://a,https://b,https://c,https://d"],
            ["HTTPS://x,https:/y,https:z", "", "https://x,https://y,https://z,https://d"],
            ["http://0x7f000001", "", "http://0177.0.0.1,http://127.1,http://127.0.0.1.,http://2130706433"],
            ["https://BÜCHER.example.", "", "https://xn--bcher-kva.example,https://EXAMPLE.,https://example"],
            ["https://[2001:0DB8:0:0::1]", "", "https://[2001:db8::1],https://[::ffff:127.0.0.1]"],
            ["https://[::1]:8000,https://%61.", "", "https://[::1],https://a,https://b"],
        ]) {
            it("matches the node endpoint order and first URLs for " + rpc, () => {
                const node = Bun.spawnSync([process.execPath, "-e", `
                    import { mock } from "bun:test"
                    const identity = {
                        solanaRpc: process.env.SOLANA_RPC,
                        heliusApiKey: process.env.HELIUS_API_KEY,
                        validatorSolanaRpcs: process.env.VALIDATOR_SOLANA_RPCS,
                    }
                    mock.module("src/config", () => ({ Config: { getInstance: () => ({ identity }) } }))
                    mock.module("src/utilities/logger", () => ({ default: {} }))
                    const { resolveSolanaEndpoints, endpointHostKey } = await import("./src/features/staking/solanaRpc")
                    const { Connection } = await import("@solana/web3.js")
                    console.log(JSON.stringify(resolveSolanaEndpoints().map(url => {
                        let refused = false
                        try {
                            new Connection(url)
                        } catch {
                            refused = true
                        }
                        return [endpointHostKey(url), url, refused]
                    })))
                `], { cwd: repo, env: { ...process.env, SOLANA_RPC: rpc, HELIUS_API_KEY: key, VALIDATOR_SOLANA_RPCS: rpcs } })
                expect(node.exitCode).toBe(0)
                const expected: [string, string, boolean][] = JSON.parse(node.stdout.toString())
                const { output, urls } = history(rpcs, rpc, key)
                const names = [...output.matchAll(/([^ ,]+) \((?:available|unknown|invalid)\)/g)].map(m => m[1])
                expect(names).toEqual(expected.map(([host]) => host))
                const refused = [...output.matchAll(/Solana client refuses (\S+) URL/g)].map(m => m[1])
                expect(refused).toEqual(expected.filter(([, , rejected]) => rejected).map(([host]) => host))
                const usable = expected.filter(([, url, rejected]) => !rejected && !/:0\/|[\\\t]/.test(url))
                    .map(([, url]) => url)
                expect(urls.sort()).toEqual(usable.sort())
            })
        }

        it("keeps the first response even if a later URL on that host would pass", () => {
            const { output, urls } = history("https://a/available, https://b", "https://A./pruned, https://c")
            expect(urls.sort()).toEqual(["https://A./pruned", "https://b", "https://c"])
            expect(output).toStartWith("WARN Solana seat-proof history: 2 hosts with seat-proof history: a (pruned), c (available), b (available)")
        })

        it.each(["https://offline,https://timeout,https://proxy,https://connect", "https://offline,https://tls", "https://http429,https://http503", "https://broken,https://error"])("warns without configuration advice for %s", rpcs => {
            const { output } = history(rpcs)
            expect(output).not.toContain("VALIDATOR_SOLANA_RPCS")
            expect(output).toStartWith("WARN Solana seat-proof history:")
            expect(output.includes("no Solana RPC reachable")).toBe(rpcs.includes("proxy"))
            expect(output).toEndWith("0 1")
        })

        it("warns without curl", () => {
            expect(runCheck("check_solana_history").line).toStartWith("WARN Solana seat-proof history: skipped: curl")
        })
    })

    describe("node-doctor --production GitHub token", () => {
        const TOKEN_REJECTED =
            "this node's GitHub token was rejected by GitHub (expired or revoked); the node operator must renew GITHUB_TOKEN"

        /** A curl that keeps its arguments and stdin, prints `stdout`, `stderr` and exits with `code`. */
        function fakeCurl(stdout: string, stderr = "", code = 0): void {
            const file = path.join(bin, "curl")
            fs.writeFileSync(
                file,
                `#!${BASH}\nprintf '%s\\n' "$@" > "${bin}/curl.args"\n` +
                    `while IFS= read -r l; do printf '%s\\n' "$l"; done > "${bin}/curl.stdin"\n` +
                    `printf ${JSON.stringify(stderr)} >&2\nprintf ${JSON.stringify(stdout)}\nexit ${code}\n`,
            )
            fs.chmodSync(file, 0o755)
        }
        const curlFile = (name: string) => fs.readFileSync(path.join(bin, `curl.${name}`), "utf8")
        const check = (token = "ghp_secret") =>
            runCheck(`NODE_ENV_VALUES[GITHUB_TOKEN]=${JSON.stringify(token)}; check_github_token`)

        it("passes when GitHub accepts the token, asking once with a bounded wait", () => {
            fakeCurl("\\n200")
            expect(check()).toEqual({ line: "PASS GitHub token: accepted by GitHub", fails: 0, warns: 0 })
            const args = curlFile("args").split("\n")
            expect(args).toContain("https://api.github.com/rate_limit")
            expect(args[args.indexOf("--max-time") + 1]).toBe("10")
        })

        it("sends the token on stdin, never on the command line", () => {
            fakeCurl("\\n200")
            check()
            expect(curlFile("args")).not.toContain("ghp_secret")
            expect(curlFile("stdin")).toBe('header = "Authorization: Bearer ghp_secret"\n')
        })

        // Octokit's createTokenAuth strips /^(token|bearer) +/i before it sends the token.
        it.each(["token ghp_secret", "Bearer ghp_secret", "BEARER   ghp_secret"])(
            "drops the scheme from '%s', as the node's GitHub client does",
            token => {
                fakeCurl("\\n200")
                expect(check(token)).toEqual({ line: "PASS GitHub token: accepted by GitHub", fails: 0, warns: 0 })
                expect(curlFile("stdin")).toBe('header = "Authorization: Bearer ghp_secret"\n')
            },
        )

        it("keeps a token that only starts with those letters", () => {
            fakeCurl("\\n200")
            check("tokenghp_secret")
            expect(curlFile("stdin")).toBe('header = "Authorization: Bearer tokenghp_secret"\n')
        })

        it("fails with the cause when GitHub rejects the token", () => {
            fakeCurl("\\n401")
            const result = check()
            expect(result.line).toBe(`FAIL GitHub token: ${TOKEN_REJECTED}`)
            expect(result.fails).toBe(1)
        })

        it("warns when GitHub cannot be reached", () => {
            fakeCurl("\\n000", "curl: (6) Could not resolve host: api.github.com\\n", 6)
            const result = check()
            expect(result.line).toBe(
                "WARN GitHub token: api.github.com could not be reached (curl: (6) Could not resolve host: api.github.com): the node reads gists there, so allow outbound HTTPS to it",
            )
            expect(result).toMatchObject({ fails: 0, warns: 1 })
        })

        it("warns on any other answer", () => {
            fakeCurl("\\n403")
            const result = check()
            expect(result.line).toStartWith("WARN GitHub token: api.github.com answered HTTP 403")
            expect(result).toMatchObject({ fails: 0, warns: 1 })
        })

        it("skips with a warning when curl is not installed", () => {
            const result = check()
            expect(result.line).toStartWith("WARN GitHub token: skipped: curl is needed")
            expect(result).toMatchObject({ fails: 0, warns: 1 })
        })

        it("leaves an empty token to the credentials check, without asking GitHub", () => {
            fakeCurl("\\n401")
            expect(check("  ")).toEqual({ line: "fails=0 warns=0", fails: 0, warns: 0 })
            expect(fs.existsSync(path.join(bin, "curl.args"))).toBe(false)
        })

        it("says in --help that --production sends the token to api.github.com", () => {
            const help = Bun.spawnSync([BASH, doctor, "--help"], { env: { PATH: process.env.PATH ?? "" } })
            expect(help.stdout.toString()).toContain("one POST per Solana RPC host")
            expect(help.exitCode).toBe(0)
            expect(help.stdout.toString()).toContain("the GitHub token (one request to api.github.com)")
        })
    })

    describe("node-doctor --production proxy trust", () => {
        const PYTHON = Bun.which("python3") as string
        beforeEach(() => fs.symlinkSync(PYTHON, path.join(bin, "python3")))

        /** check_proxy_trust with these node settings and `docker compose config` services. */
        function proxyTrust(settings: Record<string, string>, services?: Record<string, unknown>) {
            const assign = Object.entries(settings).map(([k, v]) => `NODE_ENV_VALUES[${k}]=${JSON.stringify(v)}`)
            const compose = services ? JSON.stringify({ services }) : ""
            return runCheck([...assign, `COMPOSE_CONFIG_JSON=${JSON.stringify(compose)}`, "check_proxy_trust"].join("; "))
        }
        const node = (ports: unknown[]) => ({ node: { ports } })
        const rpcOn = (host_ip?: string) => ({ target: 53550, published: "53550", protocol: "tcp", ...(host_ip ? { host_ip } : {}) })

        it("fails XFF_MODE=legacy", () => {
            const result = proxyTrust({ XFF_MODE: "legacy", TRUSTED_PROXIES: "10.0.0.5" })
            expect(result.line).toStartWith("FAIL proxy trust: XFF_MODE=legacy")
            expect(result.fails).toBe(1)
        })

        it("fails the bundled Caddy with no trusted proxy", () => {
            const result = proxyTrust({}, { ...node([]), caddy: {} })
            expect(result.line).toStartWith("FAIL proxy trust: the bundled Caddy fronts the RPC but TRUSTED_PROXIES is empty")
            expect(result.fails).toBe(1)
        })

        it("passes the bundled Caddy under docker-compose.proxy.yml", () => {
            expect(proxyTrust({ TRUSTED_PROXIES: "172.16.0.0/12" }, { ...node([]), caddy: {} })).toEqual({
                line: "PASS proxy trust: client address from X-Forwarded-For sent by 172.16.0.0/12",
                fails: 0,
                warns: 0,
            })
        })

        it("warns when a trusted range can also reach the published RPC port", () => {
            const result = proxyTrust({ TRUSTED_PROXIES: "172.16.0.0/12", RPC_PORT: "53550" }, node([rpcOn()]))
            expect(result.line).toStartWith("WARN proxy trust: TRUSTED_PROXIES is 172.16.0.0/12 and the RPC port 53550 is also published")
            expect(result).toMatchObject({ fails: 0, warns: 1 })
        })

        it("passes a trusted proxy in front of an RPC published on loopback only", () => {
            expect(proxyTrust({ TRUSTED_PROXIES: "172.19.0.1" }, node([rpcOn("127.0.0.1")])).line).toBe(
                "PASS proxy trust: client address from X-Forwarded-For sent by 172.19.0.1",
            )
        })

        it("warns when a web server on the host may relay the RPC untrusted", () => {
            fakeCommand("ss", "LISTEN 0      4096   *:443 *:*")
            const result = proxyTrust({}, node([rpcOn()]))
            expect(result.line).toStartWith("WARN proxy trust: something on this host listens on :443 and TRUSTED_PROXIES is empty")
            expect(result).toMatchObject({ fails: 0, warns: 1 })
        })

        it("passes a node reached directly", () => {
            fakeCommand("ss", "LISTEN 0      4096   0.0.0.0:22 0.0.0.0:*")
            expect(proxyTrust({}, node([rpcOn()]))).toEqual({
                line: "PASS proxy trust: no proxy: the socket address is the client",
                fails: 0,
                warns: 0,
            })
        })

        it("fails a TRUSTED_PROXIES entry the node would skip", () => {
            const result = proxyTrust({ TRUSTED_PROXIES: "172.16.0.0/12,proxy.internal" }, { ...node([]), caddy: {} })
            expect(result.line).toStartWith("FAIL proxy trust: TRUSTED_PROXIES entries proxy.internal are not IP addresses")
            expect(result.fails).toBe(1)
        })

        it("warns instead of passing when ss is missing", () => {
            const result = proxyTrust({}, node([rpcOn()]))
            expect(result.line).toStartWith("WARN proxy trust: skipped the host proxy check: ss is not installed")
            expect(result).toMatchObject({ fails: 0, warns: 1 })
        })

        it("warns when XFF_MODE=off ignores the trusted proxies", () => {
            const result = proxyTrust({ XFF_MODE: "off", TRUSTED_PROXIES: "10.0.0.5" })
            expect(result.line).toStartWith("WARN proxy trust: XFF_MODE=off ignores TRUSTED_PROXIES")
            expect(result.warns).toBe(1)
        })
    })

    describe("node-doctor sourcing", () => {
        it("defines the checks without running the doctor", () => {
            const run = Bun.spawnSync([BASH, "-c", `source "${doctor}"; type -t check_clock_sync`], {
                env: { PATH: bin },
            })
            expect(run.stdout.toString().trim()).toBe("function")
        })
    })
})

const PYTHON3 = Bun.which("python3") as string

describe("node-doctor --production genesis file", () => {
    let dir: string
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "node-doctor-genesis-"))
        fs.symlinkSync(PYTHON3, path.join(dir, "python3"))
    })
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

    const validator = (i: number, url: unknown = `http://10.0.0.${i}:53550`) => ({
        address: "0x" + i.toString(16).padStart(64, "0"),
        status: "2",
        connection_url: url,
        staked_amount: "1000000000000",
        first_seen: 0,
        valid_at: 0,
    })
    const many = (n: number) => Array.from({ length: n }, (_, i) => validator(i + 1))

    function writeGenesis(shardSize: unknown, validators: unknown[]): string {
        const file = path.join(dir, "genesis.json")
        fs.writeFileSync(file, JSON.stringify({ properties: { id: 4242, shardSize }, validators }))
        return file
    }

    /** Runs check_genesis_file alone, with the node settings and compose config given. */
    function check(settings: Record<string, string>, composeJson = ""): { lines: string[]; fails: number } {
        const assign = Object.entries(settings)
            .map(([k, v]) => `NODE_ENV_VALUES[${k}]=${JSON.stringify(v)}`)
            .join("; ") || ":"
        const run = Bun.spawnSync(
            [BASH, "-c", `source "${doctor}"; ${assign}; COMPOSE_CONFIG_JSON="$DOCTOR_COMPOSE"; check_genesis_file; echo "fails=$PROD_FAILS"`],
            { env: { PATH: dir, DOCTOR_COMPOSE: composeJson } },
        )
        const lines = run.stdout.toString().trim().split("\n")
        return { lines: lines.slice(0, -1), fails: Number(/fails=(\d+)/.exec(lines.at(-1) ?? "")?.[1]) }
    }
    const lineOf = (lines: string[], item: string) => lines.find(l => / /.test(l) && l.slice(5).startsWith(`${item}:`))

    it("mirrors the node's shardSize range", () => {
        const script = fs.readFileSync(doctor, "utf8")
        expect(Number(/^GENESIS_SHARD_SIZE_MIN=(\d+)$/m.exec(script)?.[1])).toBe(SHARD_SIZE_MIN)
        expect(Number(/^GENESIS_SHARD_SIZE_MAX=(\d+)$/m.exec(script)?.[1])).toBe(SHARD_SIZE_MAX)
    })

    it("passes a genesis the node accepts and can forge on", () => {
        const file = writeGenesis(10, many(7))
        const { lines, fails } = check({ DEMOS_GENESIS_FILE: file, DEMOS_SNAPSHOT_DIR: dir })
        expect(lines).toEqual([
            `PASS genesis file: ${file}`,
            "PASS genesis shardSize: 10",
            "PASS genesis validators: 7 in the genesis validators, quorum 7",
            "PASS genesis connection_url: 7 validators in the genesis validators",
        ])
        expect(fails).toBe(0)
    })

    it("fails a shardSize outside the range the node accepts", () => {
        for (const bad of [SHARD_SIZE_MIN - 1, SHARD_SIZE_MAX + 1, 1, "10", null]) {
            const { lines, fails } = check({ DEMOS_GENESIS_FILE: writeGenesis(bad, many(10)), DEMOS_SNAPSHOT_DIR: dir })
            expect([bad, lineOf(lines, "genesis shardSize")?.slice(0, 4)]).toEqual([bad, "FAIL"])
            expect(fails).toBe(1)
        }
        const { lines } = check({ DEMOS_GENESIS_FILE: writeGenesis(1, many(1)), DEMOS_SNAPSHOT_DIR: dir })
        expect(lineOf(lines, "genesis shardSize")).toBe(
            `FAIL genesis shardSize: properties.shardSize is 1, outside the [${SHARD_SIZE_MIN}, ${SHARD_SIZE_MAX}] the node accepts: it refuses this genesis at boot`,
        )
    })

    it("fails fewer validators than the node's quorum of shardSize", () => {
        for (const shardSize of [SHARD_SIZE_MIN, 4, 10, SHARD_SIZE_MAX]) {
            const quorum = quorumThreshold(shardSize)
            const short = check({ DEMOS_GENESIS_FILE: writeGenesis(shardSize, many(quorum - 1)), DEMOS_SNAPSHOT_DIR: dir })
            expect(lineOf(short.lines, "genesis validators")).toBe(
                `FAIL genesis validators: ${quorum - 1} in the genesis validators, below the quorum of ${quorum} ` +
                    `(2/3 + 1 of shardSize ${shardSize}): the node boots but no block after block 0 can be forged`,
            )
            const enough = check({ DEMOS_GENESIS_FILE: writeGenesis(shardSize, many(quorum)), DEMOS_SNAPSHOT_DIR: dir })
            expect(enough.fails).toBe(0)
        }
    })

    function writeSnapshotValidators(rows: unknown[]) {
        fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ files: { "validators.jsonl": { rows: rows.length } } }))
        fs.writeFileSync(path.join(dir, "validators.jsonl"), rows.map(r => JSON.stringify(r)).join("\n") + "\n")
    }

    it("counts the snapshot's validators.jsonl when the snapshot carries one", () => {
        const file = writeGenesis(10, many(1))
        writeSnapshotValidators(many(7))
        const { lines, fails } = check({ DEMOS_GENESIS_FILE: file, DEMOS_SNAPSHOT_DIR: dir })
        expect(lineOf(lines, "genesis validators")).toBe("PASS genesis validators: 7 in the snapshot's validators.jsonl, quorum 7")
        expect(lineOf(lines, "genesis connection_url")).toBe(
            "PASS genesis connection_url: 7 validators in the snapshot's validators.jsonl",
        )
        expect(fails).toBe(0)

        fs.writeFileSync(path.join(dir, "validators.jsonl"), "{ not json\n")
        const broken = check({ DEMOS_GENESIS_FILE: file, DEMOS_SNAPSHOT_DIR: dir })
        expect(lineOf(broken.lines, "genesis validators")).toStartWith(
            "FAIL genesis validators: the snapshot's validators.jsonl cannot be read",
        )
    })

    it("counts only the validators active at block 0, as the committee of block 1 is drawn", () => {
        const rows: Record<string, unknown>[] = many(7)
        rows[4] = { ...rows[4], valid_at: null }
        rows[5] = { ...rows[5], valid_at: 1 }
        rows[6] = { ...rows[6], status: "1" }
        const expected =
            '4 in %s (of 7 listed; only status "2" with valid_at 0 vote from block 1), below the quorum of 7 ' +
            "(2/3 + 1 of shardSize 10): the node boots but no block after block 0 can be forged"
        const fromGenesis = check({ DEMOS_GENESIS_FILE: writeGenesis(10, rows), DEMOS_SNAPSHOT_DIR: dir })
        expect(lineOf(fromGenesis.lines, "genesis validators")).toBe(
            "FAIL genesis validators: " + expected.replace("%s", "the genesis validators"),
        )
        writeSnapshotValidators(rows)
        const fromSnapshot = check({ DEMOS_GENESIS_FILE: writeGenesis(10, many(7)), DEMOS_SNAPSHOT_DIR: dir })
        expect(lineOf(fromSnapshot.lines, "genesis validators")).toBe(
            "FAIL genesis validators: " + expected.replace("%s", "the snapshot's validators.jsonl"),
        )
    })

    it("reads valid_at 0.0 as the node does, as the integer 0", () => {
        // JSON.stringify writes 0, so the file is written by hand: the node parses 0.0 to 0
        const lines = many(7).map(v => JSON.stringify(v).replace('"valid_at":0', '"valid_at":0.0'))
        lines[6] = lines[6].replace('"valid_at":0.0', '"valid_at":1.0')
        expect(lines[0]).toContain('"valid_at":0.0')
        const file = path.join(dir, "genesis.json")
        fs.writeFileSync(file, `{"properties":{"id":4242,"shardSize":7},"validators":[${lines.join(",")}]}`)
        const parsed = JSON.parse(fs.readFileSync(file, "utf8")).validators
        expect(parsed.filter((v: { valid_at: number }) => Number.isInteger(v.valid_at) && v.valid_at <= 0)).toHaveLength(6)
        const { lines: out, fails } = check({ DEMOS_GENESIS_FILE: file, DEMOS_SNAPSHOT_DIR: dir })
        expect(lineOf(out, "genesis validators")).toBe(
            'PASS genesis validators: 6 in the genesis validators (of 7 listed; only status "2" with valid_at 0 vote from block 1), quorum 5',
        )
        expect(fails).toBe(0)
    })

    it("checks the URLs of the snapshot's validators when the snapshot owns the set", () => {
        const rows: Record<string, unknown>[] = many(7)
        rows[2] = validator(3, "http://45.13.233.189:65550")
        rows[3] = validator(4, "")
        rows[4] = validator(5, null)
        const { connection_url: _, ...noUrl } = validator(6)
        rows[5] = noUrl
        writeSnapshotValidators(rows)
        const { lines, fails } = check({ DEMOS_GENESIS_FILE: writeGenesis(10, []), DEMOS_SNAPSHOT_DIR: dir })
        expect(lines.filter(l => l.startsWith("FAIL genesis connection_url:"))).toEqual([
            `FAIL genesis connection_url: validators.jsonl row 3 (${validator(3).address}) "http://45.13.233.189:65550" port 65550 is outside 1-65535`,
        ])
        expect(fails).toBe(1)
    })

    it("fails a validator URL no peer can dial", () => {
        const validators = many(7)
        validators[2] = validator(3, "http://45.13.233.189:65550")
        validators[4] = validator(5, "not a url")
        const { lines, fails } = check({ DEMOS_GENESIS_FILE: writeGenesis(10, validators), DEMOS_SNAPSHOT_DIR: dir })
        expect(lines.filter(l => l.startsWith("FAIL genesis connection_url:"))).toEqual([
            `FAIL genesis connection_url: validators[2] (${validator(3).address}) "http://45.13.233.189:65550" port 65550 is outside 1-65535`,
            `FAIL genesis connection_url: validators[4] (${validator(5).address}) "not a url" is not a valid URL`,
        ])
        expect(fails).toBe(2)
        const ok = many(7)
        ok[0] = validator(1, null)
        ok[1] = validator(2, "https://node2.demos.sh")
        ok[2] = validator(3, "http://[::1]:65535/")
        expect(check({ DEMOS_GENESIS_FILE: writeGenesis(10, ok), DEMOS_SNAPSHOT_DIR: dir }).fails).toBe(0)
    })

    it("fails a bare-metal node without DEMOS_GENESIS_FILE", () => {
        const { lines, fails } = check({})
        expect(lines[0]).toStartWith("FAIL genesis file: DEMOS_GENESIS_FILE is not set")
        expect(fails).toBe(1)
    })

    it("reads the file the node container mounts, and fails when nothing is mounted there", () => {
        const file = writeGenesis(1, many(1))
        const compose = (volumes: unknown[], env: Record<string, string> = {}) =>
            JSON.stringify({ services: { node: { volumes, environment: env } } })
        const dataVolume = { type: "volume", source: "node_data", target: "/app/data" }
        const mounted = check({}, compose([dataVolume, { type: "bind", source: file, target: "/app/data/genesis.json" }]))
        expect(mounted.lines[0]).toBe(`PASS genesis file: ${file}`)
        expect(lineOf(mounted.lines, "genesis shardSize")).toStartWith("FAIL genesis shardSize: properties.shardSize is 1")

        // DEMOS_GENESIS_FILE names the path inside the container
        const elsewhere = check(
            { DEMOS_GENESIS_FILE: "/app/mainnet/genesis.json" },
            compose([dataVolume, { type: "bind", source: dir, target: "/app/mainnet" }]),
        )
        expect(elsewhere.lines[0]).toBe(`PASS genesis file: ${dir}/genesis.json`)

        const bundled = check({}, compose([dataVolume]))
        expect(bundled.lines).toEqual([
            "FAIL genesis file: /app/data/genesis.json in the node container is not mounted from the host, so the node " +
                "reads the genesis bundled in the image (the testnet's): mount the published file read-only " +
                "(INSTALL.md, \"Pin the network's genesis\")",
        ])
        expect(bundled.fails).toBe(1)

        // Docker makes a directory where a bind-mounted file did not exist
        const missing = path.join(dir, "absent")
        fs.mkdirSync(missing)
        const created = check({}, compose([dataVolume, { type: "bind", source: missing, target: "/app/data/genesis.json" }]))
        expect(created.lines[0]).toStartWith(`FAIL genesis file: ${missing} is a directory`)
    })
})


describe("node-doctor identity file mode", () => {
    let dir: string
    let tools: string
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "node-doctor-key-"))
        tools = path.join(dir, "bin")
        fs.mkdirSync(tools)
        for (const name of ["stat", "wc", "grep"]) {
            fs.symlinkSync(Bun.which(name) as string, path.join(tools, name))
        }
    })
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

    const keyWithMode = (mode: number): string => {
        const file = path.join(dir, ".demos_identity")
        fs.writeFileSync(file, "0x" + "ab".repeat(64))
        fs.chmodSync(file, mode)
        return file
    }

    const sourced = (script: string, env: Record<string, string> = {}) =>
        Bun.spawnSync([BASH, "-c", `source "${doctor}"; ${script}`], {
            env: { PATH: tools, ...env },
        }).stdout.toString().trim().split("\n")

    const production = (file: string) => {
        const lines = sourced(
            `NODE_ENV_VALUES[IDENTITY_FILE]="${file}"; check_identity_file_mode; echo "fails=$PROD_FAILS warns=$PROD_WARNS"`,
        )
        return { line: lines[0], counts: lines.at(-1) }
    }

    it("--production passes 600 and stricter", () => {
        for (const mode of [0o600, 0o400]) {
            const file = keyWithMode(mode)
            const out = production(file)
            expect(out.line).toBe(`PASS identity file mode: ${file} ${mode.toString(8)}`)
            expect(out.counts).toBe("fails=0 warns=0")
        }
    })

    it("--production fails a key file group or other users can read", () => {
        for (const mode of [0o640, 0o604, 0o644, 0o660]) {
            const file = keyWithMode(mode)
            const out = production(file)
            expect(out.line).toStartWith(`FAIL identity file mode: ${file} has mode ${mode.toString(8)}`)
            expect(out.line).toContain(`chmod 600 ${file}`)
            expect(out.counts).toBe("fails=1 warns=0")
        }
    })

    it("--production warns when the file is not on this host path", () => {
        const out = production(path.join(dir, "missing"))
        expect(out.line).toStartWith("WARN identity file mode:")
        expect(out.counts).toBe("fails=0 warns=1")
    })

    it("the general identity check reports an open mode as a problem", () => {
        const file = keyWithMode(0o644)
        const lines = sourced(
            `check_identity_file; echo "failed=$CHECKS_FAILED"; printf '%s\\n' "\${PROBLEM_MESSAGES[@]}"`,
            { IDENTITY_FILE: file },
        )
        expect(lines[0]).toBe("failed=1")
        expect(lines[1]).toContain("has mode 644")

        fs.chmodSync(file, 0o600)
        expect(sourced(`check_identity_file; echo "failed=$CHECKS_FAILED"`, { IDENTITY_FILE: file })[0]).toBe(
            "failed=0",
        )
    })
})

describe("node-doctor --production genesis fork schedule", () => {
    let dir: string
    let tools: string
    const BUN = process.execPath
    // Pins of the right shape, derived so no key-looking literal is committed
    const PIN = createHash("sha256").update("node-doctor schedule pin").digest("hex")

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "node-doctor-schedule-"))
        tools = path.join(dir, "bin")
        fs.mkdirSync(tools)
        for (const name of ["env", "grep", "tail"]) {
            fs.symlinkSync(Bun.which(name) as string, path.join(tools, name))
        }
    })
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

    /** A mainnet chain id genesis declaring every fork this build knows, minus `leave`. */
    function writeGenesis(leave: string[] = []): string {
        const forks: Record<string, unknown> = {}
        for (const name of Object.keys(DEFAULT_FORK_CONFIG)) {
            if (!leave.includes(name)) forks[name] = { activationHeight: null }
        }
        const file = path.join(dir, "genesis.json")
        fs.writeFileSync(file, JSON.stringify({ properties: { id: 4242, shardSize: 10 }, forks }))
        return file
    }

    function check(settings: Record<string, string>, composeJson = "", env: Record<string, string> = {}) {
        const assign = Object.entries(settings)
            .map(([k, v]) => `NODE_ENV_VALUES[${k}]=${JSON.stringify(v)}`)
            .join("; ") || ":"
        const run = Bun.spawnSync(
            [BASH, "-c", `source "${doctor}"; ${assign}; COMPOSE_CONFIG_JSON="$DOCTOR_COMPOSE"; check_genesis_schedule; echo "fails=$PROD_FAILS warns=$PROD_WARNS"`],
            { cwd: repo, env: { PATH: tools, DOCTOR_COMPOSE: composeJson, ...env } },
        )
        const lines = run.stdout.toString().trim().split("\n")
        return { lines: lines.slice(0, -1), counts: lines.at(-1) }
    }

    const withBun = () => fs.symlinkSync(BUN, path.join(tools, "bun"))

    it("fails a genesis the node refuses at boot, with the node's own reason", () => {
        withBun()
        const file = writeGenesis(["l2psSettlement", "tlsnVerified"])
        const [reason] = genesisScheduleProblems({
            fileGenesisData: JSON.parse(fs.readFileSync(file, "utf8")),
            pin: PIN,
            blockPin: PIN,
        })
        expect(reason).toStartWith("the genesis does not declare l2psSettlement, tlsnVerified")
        const out = check({ DEMOS_GENESIS_FILE: file, EXPECTED_GENESIS_HASH: PIN, EXPECTED_GENESIS_BLOCK_HASH: PIN })
        expect(out.lines).toEqual([`FAIL genesis fork schedule: the node refuses to boot on it: ${reason}`])
        expect(out.counts).toBe("fails=1 warns=0")
    }, 30_000)

    it("passes a genesis the node's boot check accepts", () => {
        withBun()
        const out = check({ DEMOS_GENESIS_FILE: writeGenesis(), EXPECTED_GENESIS_HASH: PIN, EXPECTED_GENESIS_BLOCK_HASH: PIN })
        expect(out.lines).toEqual(["PASS genesis fork schedule: the node's boot check accepts it"])
        expect(out.counts).toBe("fails=0 warns=0")
    }, 30_000)

    it("warns that the check was skipped on a bare-metal host without bun", () => {
        const out = check({ DEMOS_GENESIS_FILE: writeGenesis(["tlsnVerified"]) })
        expect(out.lines[0]).toStartWith("WARN genesis fork schedule: skipped: bun is needed")
        expect(out.counts).toBe("fails=0 warns=1")
    })

    it("runs the check in the node image under compose, with the container's settings", () => {
        // Stands in for `docker compose run`: the container gets the node's environment
        const expected = "compose run --rm --no-deps -T node bun scripts/genesis-schedule-check.ts"
        fs.writeFileSync(
            path.join(tools, "docker"),
            `#!${BASH}\n[ "$*" = "${expected}" ] || { echo "unexpected docker $*" >&2; exit 125; }\nshift 7\nexec "${BUN}" "$@"\n`,
        )
        fs.chmodSync(path.join(tools, "docker"), 0o755)
        const compose = JSON.stringify({ services: { node: {} } })
        const file = writeGenesis(["tlsnVerified"])
        const refused = check({}, compose, { DEMOS_GENESIS_FILE: file, EXPECTED_GENESIS_HASH: PIN })
        expect(refused.lines).toHaveLength(1)
        expect(refused.lines[0]).toStartWith(
            "FAIL genesis fork schedule: the node refuses to boot on it: the genesis does not declare tlsnVerified",
        )

        fs.writeFileSync(path.join(tools, "docker"), `#!${BASH}\necho "no such service: node" >&2\nexit 1\n`)
        const broken = check({}, compose)
        expect(broken.lines).toEqual([
            "FAIL genesis fork schedule: the node's boot check did not run (exit 1): no such service: node",
        ])
    }, 30_000)
})

describe("node-doctor --production web2 identity credentials under keylessWeb2Identity", () => {
    let dir: string
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "node-doctor-keyless-"))
        fs.symlinkSync(PYTHON3, path.join(dir, "python3"))
    })
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

    function genesisWith(keyless: unknown, raw?: string): string {
        const file = path.join(dir, "genesis.json")
        const forks = keyless === undefined ? {} : { keylessWeb2Identity: keyless }
        fs.writeFileSync(file, raw ?? JSON.stringify({ properties: { id: 4242, shardSize: 3 }, forks }))
        return file
    }

    for (const height of [undefined, null, 0, 100]) {
        it("checks Solana only for scheduled NFT gating at " + height, () => {
            const forks = height === undefined ? {} : { nftValidatorGating: { activationHeight: height } }
            const file = genesisWith(undefined, JSON.stringify({ properties: { shardSize: 3 }, forks }))
            const { lines } = run({ DEMOS_GENESIS_FILE: file, DEMOS_SNAPSHOT_DIR: dir })
            expect(line(lines, "Solana seat-proof history")).toContain(height == null ? "not needed" : "4 hosts with seat-proof history")
        })
    }

    /** The credential lines after check_genesis_file read `file`, every credential empty. */
    function credentialLines(file: string, token = ""): string[] {
        const settings = { DEMOS_GENESIS_FILE: file, DEMOS_SNAPSHOT_DIR: dir, GITHUB_TOKEN: token }
        const assign = Object.entries(settings)
            .map(([k, v]) => `NODE_ENV_VALUES[${k}]=${JSON.stringify(v)}`)
            .join("; ")
        const run = Bun.spawnSync(
            [BASH, "-c", `source "${doctor}"; ${assign}; check_genesis_file >/dev/null; check_web2_identity_credentials; check_github_token`],
            { env: { PATH: dir } },
        )
        return run.stdout.toString().trim().split("\n")
    }

    it("reports the credentials as not needed when the genesis schedules the fork at 0", () => {
        const lines = credentialLines(genesisWith({ activationHeight: 0 }), "ghp_expired")
        expect(lines).toEqual([
            "PASS GITHUB_TOKEN: not needed: the genesis schedules keylessWeb2Identity at 0, so GitHub identity links go through TLSNotary only",
            "PASS DISCORD_BOT_TOKEN: not needed: the genesis schedules keylessWeb2Identity at 0, so Discord identity links go through TLSNotary only",
            "PASS RAPID_API_KEY: not needed: the genesis schedules keylessWeb2Identity at 0, so Twitter/X identity links go through TLSNotary only",
        ])
    })

    it("reads a height written as 0.0 as 0, like the node", () => {
        const raw = '{"properties":{"id":4242,"shardSize":3},"forks":{"keylessWeb2Identity":{"activationHeight":0.0}}}'
        const lines = credentialLines(genesisWith(undefined, raw))
        expect(lines.filter(l => l.startsWith("FAIL"))).toEqual([])
        expect(lines).toHaveLength(3)
    })

    it("still fails empty credentials when the fork is absent, unscheduled or later", () => {
        for (const keyless of [
            undefined,
            { activationHeight: null },
            { activationHeight: 10 },
            { activationHeight: "0" },
            { activationHeight: false },
        ]) {
            const lines = credentialLines(genesisWith(keyless))
            expect([keyless, lines.filter(l => l.startsWith("FAIL")).map(l => l.split(":")[0])]).toEqual([
                keyless,
                ["FAIL GITHUB_TOKEN", "FAIL DISCORD_BOT_TOKEN", "FAIL RAPID_API_KEY"],
            ])
        }
    })
})
