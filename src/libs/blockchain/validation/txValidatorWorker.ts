import { parentPort, workerData } from "worker_threads"
import { validateTx } from "./txValidator"
import { verifySystemRelayTx } from "./systemRelayTx"
import { signEd25519AsSdk, verifyEd25519Native } from "../../crypto/ed25519Native"
import { verifyXmSignature, type XmSignatureVerdict } from "../../identity/xmSignature"
import type {
    TxValidationResult,
    WorkerInitData,
    WorkerRequest,
    WorkerResponse,
} from "./types"
// Same path-bypass as txValidator.ts: avoid the encryption package index so we
// don't transitively load zK (ffjavascript → web-worker), which crashes inside
// worker_threads. See the long comment in txValidator.ts.
import {
    unifiedCrypto as ucrypto,
} from "../../../../node_modules/@kynesyslabs/demosdk/build/encryption/unifiedCrypto.js"

if (!parentPort) {
    throw new Error("txValidatorWorker must be loaded as a worker_threads worker")
}

const port = parentPort

// Surfaces structured-clone failures on inbound messages. The worker is still
// alive but a request was lost — exit non-zero so the parent treats it as a
// crash and tears the node down.
port.on("messageerror", err => {
    console.error("[txValidatorWorker] messageerror:", err)
    process.exit(1)
})

port.on("message", async (msg: WorkerRequest) => {
    if (msg.type === "shutdown") {
        // Cooperative exit. Pool waits for in-flight requests to drain before
        // sending shutdown, so it's safe to terminate here.
        process.exit(0)
        return
    }

    try {
        if (msg.type === "validate") {
            const results: TxValidationResult[] = []
            for (const tx of msg.txs) {
                results.push(
                    await validateTx(
                        tx,
                        msg.identityHints[tx.hash] ?? null,
                        msg.isPostFork,
                        msg.signatureDomain,
                    ),
                )
            }
            port.postMessage({
                type: "validateResult",
                requestId: msg.requestId,
                results,
            } satisfies WorkerResponse)
            return
        }

        if (msg.type === "sign") {
            let signedObject: Awaited<ReturnType<typeof ucrypto.sign>>
            if (msg.algorithm === "ed25519") {
                // Signed natively; the bytes match the library's signature.
                const identity = await ucrypto.getIdentity("ed25519")
                signedObject = {
                    algorithm: "ed25519",
                    signature: signEd25519AsSdk(msg.data, identity.privateKey as Uint8Array),
                    message: msg.data,
                    publicKey: identity.publicKey,
                } as typeof signedObject
            } else {
                signedObject = await ucrypto.sign(msg.algorithm, msg.data)
            }
            port.postMessage({
                type: "signResult",
                requestId: msg.requestId,
                signedObject,
            } satisfies WorkerResponse)
            return
        }

        if (msg.type === "verify") {
            // A key or signature the library cannot read does not verify;
            // it is the sender's input, never a reason to fail the request.
            let result = false
            try {
                const { algorithm, message, signature, publicKey } = msg.signedObject
                // Raw ed25519 bytes are checked natively; other shapes go to the library.
                result =
                    algorithm === "ed25519" &&
                    message instanceof Uint8Array &&
                    signature instanceof Uint8Array &&
                    publicKey instanceof Uint8Array
                        ? verifyEd25519Native(message, signature, publicKey)
                        : await ucrypto.verify(msg.signedObject)
            } catch {
                result = false
            }
            port.postMessage({
                type: "verifyResult",
                requestId: msg.requestId,
                result,
            } satisfies WorkerResponse)
            return
        }
        if (msg.type === "verifyRelayTx") {
            const result = await verifySystemRelayTx(
                JSON.parse(msg.txJson),
                msg.refuseSmallOrderEd25519,
            )
            port.postMessage({
                type: "verifyRelayTxResult",
                requestId: msg.requestId,
                result,
            } satisfies WorkerResponse)
            return
        }

        if (msg.type === "verifyXmSignature") {
            let result: XmSignatureVerdict
            try {
                // Throws for a chain that is not in WORKER_XM_CHAINS
                result = { verified: await verifyXmSignature(msg.check) }
            } catch (err) {
                // A signature the verifier cannot read is a verdict, not a worker fault.
                result = { error: String(err) }
            }
            port.postMessage({
                type: "verifyXmSignatureResult",
                requestId: msg.requestId,
                result,
            } satisfies WorkerResponse)
            return
        }
    } catch (err) {
        port.postMessage({
            type: "fatal",
            requestId: (msg as { requestId?: string }).requestId,
            error: err instanceof Error ? err.message : String(err),
        } satisfies WorkerResponse)
    }
})

// Boot identity from the master seed so ucrypto.sign() works inside this
// worker. The pool blocks start() until every worker has signaled ready,
// which only happens after this completes. A failure here propagates up via
// the unhandledRejection path → process exits non-zero → pool treats it as
// a startup crash.
async function init(): Promise<void> {
    const init = workerData as WorkerInitData | undefined
    if (!init?.masterSeed) {
        throw new Error(
            "txValidatorWorker: workerData.masterSeed missing; cannot derive node identity",
        )
    }
    await ucrypto.ensureSeed(init.masterSeed)
    await ucrypto.generateAllIdentities(init.masterSeed)
}

await init()

// Signal readiness only after the module has fully loaded (all imports
// resolved, identities generated, listeners registered). The pool blocks
// start() until every worker emits this, so a worker that fails to import
// or fails identity setup surfaces as a startup timeout / crash instead of
// a silent hang on the first request.
port.postMessage({ type: "ready" } satisfies WorkerResponse)
