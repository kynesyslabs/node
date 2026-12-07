/**
 * End-to-end evidence for atomic Works on a 4-node devnet with the
 * atomicWork fork active. Start it with ./e2e.sh, not directly.
 *
 * Every transaction is built and signed with the SDK builder. The scenario
 * covers a DACS purchase end to end, the node-built receipt, refusals
 * (forged role signature, a job phase already paid, a sender-chosen or
 * re-settled slot, undeclared effect, a payment other than the signed one,
 * expired deadline, payer other than the submitter), a replay, reading Works back
 * from a node that did not produce the block, and a validator killed and
 * recovered mid-run. It exits non-zero if any check fails.
 */
import crypto, { createHash, randomBytes } from "node:crypto"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"

// Run through ./e2e.sh, which brings the network up and sets these.
const NODE = process.env.NODE_ROOT ?? new URL("../..", import.meta.url).pathname
const SDK_BUILD = process.env.SDK_BUILD
if (!SDK_BUILD) throw new Error("SDK_BUILD must point at an SDK build with atomicWork support")
const { Demos, DemosTransactions } = await import(`${SDK_BUILD}/websdk/index.js`)
const { jcsCanonicalize } = await import(`${NODE}/src/libs/crypto/jcs.ts`)
const vectors = JSON.parse(readFileSync(`${NODE}/src/libs/atomic-work/__fixtures__/workid.vectors.json`, "utf8"))

const dev = process.env.IDENTITIES ?? `${NODE}/testing/devnet/identities`
const mnemonic = readFileSync(`${dev}/node1.identity`, "utf8").trim()
const SENDER = readFileSync(`${dev}/node1.pubkey`, "utf8").trim()
const PAYEE = readFileSync(`${dev}/node3.pubkey`, "utf8").trim()
const DBS = ["node1_db", "node2_db", "node3_db", "node4_db"]

// An absolute path, not a name looked up in PATH: a writable directory
// earlier in PATH would otherwise decide what this harness runs.
const DOCKER = [process.env.DOCKER_BIN, "/usr/bin/docker", "/usr/local/bin/docker"].find(
    (p): p is string => !!p && p.startsWith("/") && existsSync(p),
)
if (!DOCKER) throw new Error("docker not found at /usr/bin or /usr/local/bin; set DOCKER_BIN to its absolute path")

const sha = (s: string) => createHash("sha256").update(s).digest("hex")
const hex = () => randomBytes(32).toString("hex")
const sql = (db: string, q: string) =>
    execFileSync(DOCKER, ["exec", "demos-devnet-postgres", "psql", "-U", "demosuser", "-d", db, "-Atc", q]).toString().trim()
const everyNode = (q: string) => DBS.map(db => sql(db, q))
const step = (n: string) => console.log(`\n== ${n}`)
function check(ok: boolean, what: string) {
    console.log(`${ok ? "PASS" : "FAIL"}  ${what}`)
    if (!ok) process.exitCode = 1
}
async function until(fn: () => boolean, secs = 90) {
    for (let i = 0; i < secs / 3; i++) {
        if (fn()) return true
        await new Promise(r => setTimeout(r, 3000))
    }
    return false
}

const demos = new Demos()
await demos.connect("http://localhost:53551")
await demos.connectWallet(mnemonic)

// A DACS purchase: the reference intent, a fresh job, and role keys a node can check.
function keypair() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519")
    return { hex: "0x" + publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"), privateKey }
}
const opPayload = (intent: any, id: string) => intent.operations.find((o: any) => o.operationId === id).payload
interface PurchaseOptions {
    signWith?: Record<string, ReturnType<typeof keypair>>
    expiresAt?: number
    payerAccount?: string
    amount?: string
    slotExpected?: { state: string; generation: number }
}
// The signed payment pays PAYEE `amount` from the payer, and the slot it
// claims is the intent's job phase, under a digest over exactly that payment.
function purchase(jobId: string, opts: PurchaseOptions = {}) {
    const { signWith, expiresAt, payerAccount = SENDER, amount = "1000", slotExpected } = opts
    const keys = Object.fromEntries(["buyer", "seller", "orchestrator", "payer"].map(r => [r, keypair()]))
    const intent = structuredClone(vectors.cases[0].intent)
    intent.jobId = jobId
    if (expiresAt !== undefined) intent.expiresAt = expiresAt
    const payment = Object.assign(opPayload(intent, "payment"), { from: payerAccount, to: PAYEE, amount })
    const slot = opPayload(intent, "payment-slot")
    slot.slotKey = { networkId: intent.networkId, railId: intent.railId, jobId, phaseIndex: intent.phaseIndex }
    if (slotExpected) slot.expected = slotExpected
    const commitment = opPayload(intent, "commitment")
    slot.conflictDigest = sha("dacs-atomic-payment-slot:v1:" + jcsCanonicalize({
        ...slot.slotKey,
        agreementHash: commitment.artifact.agreementHash,
        commitmentLogicalAddress: commitment.logicalAddress,
        payer: payment.from, payee: payment.to, asset: payment.asset, amount: payment.amount,
    }))
    const resourceKey = sha("dacs-atomic-payment-slot-key:v1:" + jcsCanonicalize(slot.slotKey))
    // The payer's native account is the one the payment debits: the submitter.
    intent.roleRoster = intent.roleRoster.map((r: any) => ({
        ...r,
        signer: keys[r.role].hex,
        ...(r.role === "payer" ? { nativeAccount: payerAccount } : {}),
    }))
    const workId = sha("dacs-atomic-work:v1:" + jcsCanonicalize(intent))
    const authorizations = intent.operations.flatMap((op: any, operationIndex: number) =>
        op.requiredRoles.map((role: string) => {
            const auth: Record<string, unknown> = {
                authorizationVersion: "1", algorithm: "ed25519", workId,
                executionProfile: intent.executionProfile, networkId: intent.networkId, railId: intent.railId,
                jobId: intent.jobId, phaseIndex: intent.phaseIndex, operationId: op.operationId, operationIndex,
                operationKind: op.kind, role, signer: keys[role].hex,
            }
            const signed = "dacs-atomic-work-authorization:v1:" + sha(jcsCanonicalize(auth))
            auth.value = crypto.sign(null, Buffer.from(signed), (signWith ?? keys)[role].privateKey).toString("base64url")
            return auth
        }),
    )
    return {
        intent, workId, authorizations, bytesHash: sha(jcsCanonicalize(intent)),
        amount, resourceKey, conflictDigest: slot.conflictDigest as string, expected: slot.expected,
    }
}
function put(name: string, discriminator: string, value: Record<string, unknown>) {
    const target = "stor-" + sha("demos-atomic-storage-address:v1:" + jcsCanonicalize({ writer: SENDER, name, discriminator })).slice(0, 40)
    return { type: "storage-program-put", target, writer: SENDER, name, discriminator, mode: "create-only", valueDigest: sha(jcsCanonicalize(value)), value }
}
function artifactOf(p: ReturnType<typeof purchase>, operationId: string) {
    return p.intent.operations.find((o: any) => o.operationId === operationId).payload.artifact
}
function slotEdit(p: ReturnType<typeof purchase>, transition: "settle" | "rollback", resourceKey = p.resourceKey) {
    return { type: "resource-slot-cas", resourceKey, expected: p.expected, transition, workId: p.workId, conflictDigest: p.conflictDigest }
}
function purchaseEdits(p: ReturnType<typeof purchase>, tag: string, resourceKey = p.resourceKey) {
    return [
        { type: "work-attempt", workId: p.workId, attemptId: `${tag}-a1`, canonicalBytesHash: p.bytesHash, attemptClass: "normal", replacementFor: null },
        // Each write stores the artifact its operation declares: the node
        // pairs writes with operations by that value.
        put("buyer-vet", tag, artifactOf(p, "buyer-vet")),
        put("seller-vet", tag, artifactOf(p, "seller-vet")),
        put("commitment", tag, artifactOf(p, "commitment")),
        slotEdit(p, "settle", resourceKey),
    ]
}
const pays = (p: ReturnType<typeof purchase>) => [{ to: PAYEE, amount: p.amount }]
async function send(payload: unknown) {
    try {
        const tx = await DemosTransactions.atomicWork(payload, demos)
        const res = await demos.broadcast(await demos.confirm(tx))
        return { tx, res, ok: res.result === 200 && res.response !== false && !res.extra?.error }
    } catch (e) {
        return { tx: null, res: { error: String(e) }, ok: false }
    }
}
const workRows = (id: string) => everyNode(`select count(*) from gcr_atomic_works where "workId"='${id}'`)

const w1 = purchase("JOB-" + hex().slice(0, 20), { amount: "500000000000" })
const slotKey = w1.resourceKey
const payeeBefore = everyNode(`select balance from gcr_main where pubkey='${PAYEE}'`)

step("1. a DACS purchase: 3 writes, a slot claim and a payment, all role-signed")
const r1 = await send({ intent: w1.intent, authorizations: w1.authorizations, edits: purchaseEdits(w1, "w1"), transfers: pays(w1) })
console.log("broadcast:", JSON.stringify(r1.res.response ?? r1.res).slice(0, 160))
check(await until(() => workRows(w1.workId).every(c => c === "1")), "purchase recorded on all 4 nodes")
check(everyNode(`select state from gcr_resource_slots where "resourceKey"='${slotKey}'`).every(s => s === "settled"), "payment slot settled on every node")
check(everyNode(`select count(*) from gcr_storageprogram where metadata->'atomicWork' is not null`).every(c => c === "3"), "all three writes stored on every node")

step("1b. the node built the receipt and committed to it with the effects")
const receipts = everyNode(`select receipt::text from gcr_atomic_works where "workId"='${w1.workId}'`).map(r => JSON.parse(r))
const commitments = receipts.map(r => r.receiptCommitment)
check(commitments.every(c => /^[0-9a-f]{64}$/.test(c) && c === commitments[0]), "same receipt commitment on every node")
const { receiptCommitment: _drop, ...core } = receipts[0]
check(sha("dacs-atomic-work-receipt:v1:" + jcsCanonicalize(core)) === commitments[0], "commitment recomputes from the stored receipt")
check(everyNode(`select record->>'receiptCommitment' from gcr_resource_slots where "resourceKey"='${slotKey}'`).every(c => c === commitments[0]), "the settled slot names that receipt")
const landedAt = sql("node1_db", `select "blockNumber" from transactions where hash='${r1.tx.hash}'`)
check(receipts[0].blockRef.height === landedAt, `receipt names the block it landed in (${landedAt})`)
check(receipts[0].winningAttempt.nativeTransactionRef.value === r1.tx.hash, "receipt names the transaction that won")
const blockTs = Number(JSON.parse(sql("node1_db", `select (content#>>'{}') from blocks where number=${landedAt}`)).timestamp) * 1000
check(receipts.every(r => r.blockRef.timestamp === blockTs), `receipt carries the block's consensus time on every node (${blockTs})`)
check((receipts[0].operationResults as any[]).length === 6 && receipts[0].operationResults.every((o: any) => o.status === "committed"), "one committed result per operation")
const nonces = (receipts[0].operationResults as any[]).filter(o => o.storageOutput).map(o => o.storageOutput.nonce)
check(new Set(nonces).size === 3, `each write carries its own nonce (${nonces.join(", ")})`)
check(receipts.every(r => r.effects.slots[0].after.state === "settled" && r.effects.writes.length === 3 && r.effects.transfers[0].to === PAYEE), "receipt commits to the slot it settled, the writes and the payment")
check(everyNode(`select count(*) from transactions where type='atomicWork' and ((case json_typeof(content) when 'string' then (content#>>'{}')::jsonb else content::jsonb end) -> 'gcr_edits') @> '[{"type":"work-attempt","workId":"${w1.workId}"}]'::jsonb`).every(c => c === "1"), "an included attempt is found by its Work id on the stored transactions")
const payeeAfter = everyNode(`select balance from gcr_main where pubkey='${PAYEE}'`)
check(payeeAfter.every((b, i) => BigInt(b) - BigInt(payeeBefore[i]) === 500000000000n), "payee paid exactly once on every node")

step("2. a purchase with a forged role signature is refused")
const impostor = Object.fromEntries(["buyer", "seller", "orchestrator", "payer"].map(r => [r, keypair()]))
const w2 = purchase("JOB-" + hex().slice(0, 20), { signWith: impostor })
const r2 = await send({ intent: w2.intent, authorizations: w2.authorizations, edits: purchaseEdits(w2, "w2"), transfers: pays(w2) })
console.log("broadcast:", JSON.stringify(r2.res.extra ?? r2.res).slice(0, 200))
check(!r2.ok, "submission refused")

step("3. a second Work for the job phase already paid is refused")
const w3 = purchase(w1.intent.jobId, { expiresAt: w1.intent.expiresAt - 1 })
check(w3.workId !== w1.workId && w3.resourceKey === slotKey, "a different Work for the same job phase claims the same slot")
const r3 = await send({ intent: w3.intent, authorizations: w3.authorizations, edits: purchaseEdits(w3, "w3"), transfers: pays(w3) })
console.log("broadcast:", JSON.stringify(r3.res.extra ?? r3.res).slice(0, 200))
check(!r3.ok, "submission refused")

step("3b. a slot key chosen by the sender instead of derived from the job phase is refused")
const w3b = purchase(w1.intent.jobId, { expiresAt: w1.intent.expiresAt - 2 })
const r3b = await send({ intent: w3b.intent, authorizations: w3b.authorizations, edits: purchaseEdits(w3b, "w3b", hex()), transfers: pays(w3b) })
console.log("broadcast:", JSON.stringify(r3b.res.extra ?? r3b.res).slice(0, 200))
check(!r3b.ok, "submission refused")

step("3c. a Work that expects the paid slot to be settled is refused")
const w3c = purchase(w1.intent.jobId, { expiresAt: w1.intent.expiresAt - 3, slotExpected: { state: "settled", generation: 0 } })
const r3c = await send({ intent: w3c.intent, authorizations: w3c.authorizations, edits: purchaseEdits(w3c, "w3c"), transfers: pays(w3c) })
console.log("broadcast:", JSON.stringify(r3c.res.extra ?? r3c.res).slice(0, 200))
check(!r3c.ok, "submission refused")

step("4. a purchase whose effects differ from its intent is refused")
const w4 = purchase("JOB-" + hex().slice(0, 20))
const r4 = await send({ intent: w4.intent, authorizations: w4.authorizations, edits: purchaseEdits(w4, "w4"), transfers: [...pays(w4), ...pays(w4)] })
console.log("broadcast:", JSON.stringify(r4.res.extra ?? r4.res).slice(0, 200))
check(!r4.ok, "submission refused")

step("4a. a payment to another recipient, or of another amount, than the signed one is refused")
const w4a = purchase("JOB-" + hex().slice(0, 20))
const r4aTo = await send({ intent: w4a.intent, authorizations: w4a.authorizations, edits: purchaseEdits(w4a, "w4a"), transfers: [{ to: SENDER, amount: w4a.amount }] })
console.log("broadcast:", JSON.stringify(r4aTo.res.extra ?? r4aTo.res).slice(0, 200))
check(!r4aTo.ok, "another recipient: submission refused")
const r4aAmount = await send({ intent: w4a.intent, authorizations: w4a.authorizations, edits: purchaseEdits(w4a, "w4a2"), transfers: [{ to: PAYEE, amount: "1" }] })
console.log("broadcast:", JSON.stringify(r4aAmount.res.extra ?? r4aAmount.res).slice(0, 200))
check(!r4aAmount.ok, "another amount: submission refused")

step("4b. a purchase whose deadline has passed is refused")
const expired = purchase("JOB-" + hex().slice(0, 20), { expiresAt: blockTs - 1 })
const r4b = await send({ intent: expired.intent, authorizations: expired.authorizations, edits: purchaseEdits(expired, "w4b"), transfers: pays(expired) })
console.log("broadcast:", JSON.stringify(r4b.res.extra ?? r4b.res).slice(0, 200))
check(!r4b.ok, "submission refused")

step("4c. a purchase whose payer is not the submitter is refused")
const relayed = purchase("JOB-" + hex().slice(0, 20), { payerAccount: PAYEE })
const r4c = await send({ intent: relayed.intent, authorizations: relayed.authorizations, edits: purchaseEdits(relayed, "w4c"), transfers: pays(relayed) })
console.log("broadcast:", JSON.stringify(r4c.res.extra ?? r4c.res).slice(0, 220))
check(!r4c.ok, "submission refused")

await new Promise(r => setTimeout(r, 25000))
check([w2, w3, w3b, w3c, w4, w4a, expired, relayed].every(w => workRows(w.workId).every(c => c === "0")), "none of the refused purchases reached any node")
check(everyNode(`select balance from gcr_main where pubkey='${PAYEE}'`).every((b, i) => b === payeeAfter[i]), "payee received nothing more")

step("5. a replay of the purchase is accepted and writes nothing")
const beforeReplay = everyNode(`select balance||':'||nonce from gcr_main where pubkey='${SENDER}'`)
const r5 = await send({ intent: w1.intent, edits: [{ type: "work-attempt", workId: w1.workId, attemptId: "w1-replay", canonicalBytesHash: w1.bytesHash, attemptClass: "replay", replacementFor: null }] })
check(r5.ok && (await until(() => everyNode(`select count(*) from transactions where hash='${r5.tx.hash}' and status='confirmed'`).every(c => c === "1"))), "replay included on all 4 nodes")
check(everyNode(`select "winnerAttemptId" from gcr_atomic_works where "workId"='${w1.workId}'`).every(a => a === "w1-a1"), "winner unchanged")
const afterReplay = everyNode(`select balance||':'||nonce from gcr_main where pubkey='${SENDER}'`)
check(afterReplay.every((a, i) => {
    const [b0, n0] = beforeReplay[i].split(":"), [b1, n1] = a.split(":")
    return b0 === b1 && Number(n1) === Number(n0) + 1
}), "the replay spent the sender's nonce and charged no fee, on every node")

step("5b. a Work that rolls its slot back is recorded as rolled back, with no effects")
const w5b = purchase("JOB-" + hex().slice(0, 20))
const slot5b = w5b.resourceKey
const r5b = await send({
    intent: w5b.intent,
    authorizations: w5b.authorizations,
    edits: [
        { type: "work-attempt", workId: w5b.workId, attemptId: "w5b-a1", canonicalBytesHash: w5b.bytesHash, attemptClass: "normal", replacementFor: null },
        slotEdit(w5b, "rollback"),
    ],
})
check(r5b.ok && (await until(() => workRows(w5b.workId).every(c => c === "1"))), "rolled-back Work recorded on all 4 nodes")
check(everyNode(`select state from gcr_resource_slots where "resourceKey"='${slot5b}'`).every(s => s === "rolled-back"), "its slot is rolled-back on every node")
const rolled = everyNode(`select receipt::text from gcr_atomic_works where "workId"='${w5b.workId}'`).map(r => JSON.parse(r))
check(rolled.every(r => r.outcome === "rolled-back" && r.operationResults.every((o: any) => o.status !== "committed")), "its receipt says rolled-back, with no operation committed")

step("6. reading Works back from any node")
async function nodeCall(port: number, message: string, data: unknown) {
    const res = await fetch(`http://localhost:${port}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ method: "nodeCall", params: [{ message, data, muid: "e2e" }] }),
    })
    return (await res.json()) as { result: number; response: any }
}
function attested(answer: any): boolean {
    const { statement, attestation } = answer
    if (sha(jcsCanonicalize(statement)) !== attestation.digest) return false
    const key = crypto.createPublicKey({
        key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(attestation.signer.replace(/^0x/, ""), "hex")]),
        format: "der",
        type: "spki",
    })
    return crypto.verify(null, Buffer.from(attestation.digest), key, Buffer.from(attestation.signature.replace(/^0x/, ""), "hex"))
}
const caps = await Promise.all([53551, 53553].map(p => nodeCall(p, "getAtomicWorkCapability", {})))
check(caps.every(c => c.response.advertised && c.response.capability.profiles.includes("dacs-purchase-v1")), "capability advertised with the DACS purchase profile")
check(caps[0].response.digest === caps[1].response.digest, "two nodes advertise the same capability digest")
const rec = await nodeCall(53553, "getAtomicWorkReceipt", { workId: w1.workId })
check(rec.result === 200 && rec.response.verified === true, "receipt served by a node that did not produce the block, and it verifies")
check(rec.response.receiptCommitment === commitments[0] && rec.response.block.hash === sql("node3_db", `select hash from blocks where number=${landedAt}`), "served receipt names the committed block")
const st1 = await nodeCall(53553, "getAtomicWorkStatus", { workId: w1.workId })
check(st1.response.statement.state === "included-committed" && attested(st1.response), "purchase: included-committed, signed by the node")
const st2 = await nodeCall(53553, "getAtomicWorkStatus", { workId: w2.workId })
check(st2.response.statement.state === "unknown" && attested(st2.response), "refused purchase: unknown (indeterminate), signed")
const st5b = await nodeCall(53553, "getAtomicWorkStatus", { workId: w5b.workId })
check(st5b.response.statement.state === "included-rolled-back" && attested(st5b.response), "rolled-back Work: included-rolled-back, signed")
const st5 = await nodeCall(53553, "getAtomicWorkStatus", { txHash: r5.tx.hash })
check(st5.response.statement.state === "included-replay" && attested(st5.response), "replay transaction: included-replay, signed")
const forged = structuredClone(st1.response)
forged.statement.state = "unknown"
check(!attested(forged), "a tampered status no longer verifies")

step("7. all nodes agree")
const snap = (db: string) =>
    sql(db, `select md5(coalesce(string_agg("workId"||"winnerAttemptId"||coalesce("receiptCommitment",''), ',' order by "workId"),'')) from gcr_atomic_works`) +
    sql(db, `select md5(coalesce(string_agg(pubkey||balance, ',' order by pubkey),'')) from gcr_main`) +
    sql(db, `select hash from blocks order by number desc offset 1 limit 1`)
const snaps = DBS.map(snap)
check(snaps.every(s => s === snaps[0]), "Work state, every balance and the block hash identical on all 4 nodes")
step("8. a node killed mid-run recovers and agrees")
execFileSync(DOCKER, ["kill", "-s", "KILL", "demos-devnet-node-3"])
const w8 = purchase("JOB-" + hex().slice(0, 20))
const r8 = await send({ intent: w8.intent, authorizations: w8.authorizations, edits: purchaseEdits(w8, "w8"), transfers: pays(w8) })
check(r8.ok, "a purchase commits while a node is down")
const upNodes = ["node1_db", "node2_db", "node4_db"]
check(await until(() => upNodes.every(db => sql(db, `select count(*) from gcr_atomic_works where "workId"='${w8.workId}'`) === "1")), "the running nodes record it")
execFileSync(DOCKER, ["start", "demos-devnet-node-3"])
check(await until(() => sql("node3_db", `select count(*) from gcr_atomic_works where "workId"='${w8.workId}'`) === "1", 240), "the killed node catches up and records the same Work")
// Compared at one fixed height every node has reached: the chain keeps
// growing while this reads, so "the latest block" is a moving target.
const height = sql("node1_db", "select max(number) from blocks")
await until(() => DBS.every(db => Number(sql(db, "select coalesce(max(number),0) from blocks")) >= Number(height)), 120)
const stateAt = (db: string) => ({
    works: sql(db, `select md5(coalesce(string_agg("workId"||"winnerAttemptId"||coalesce("receiptCommitment",''), ',' order by "workId"),'')) from gcr_atomic_works`),
    balances: sql(db, `select md5(coalesce(string_agg(pubkey||balance, ',' order by pubkey),'')) from gcr_main`),
    block: sql(db, `select hash from blocks where number=${height}`),
})
const recovered = DBS.map(stateAt)
const differs = (["works", "balances", "block"] as const).filter(k => recovered.some(r => r[k] !== recovered[0][k]))
if (differs.length) console.log("differs:", differs.join(", "), JSON.stringify(recovered))
check(differs.length === 0, `after recovery, Work state, balances and block ${height}'s hash match on all 4 nodes`)

console.log(process.exitCode ? "\nE2E FAILED" : "\nE2E PASSED")
