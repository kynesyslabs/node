import log from "src/utilities/logger"
import Datasource from "@/model/datasource"
import { MerkleTreeManager } from "@/features/zk/merkle/MerkleTreeManager"
import { getCurrentMerkleTreeState } from "@/features/zk/merkle/updateMerkleTreeAfterBlock"
import { UsedNullifier } from "@/model/entities/GCRv2/UsedNullifier"
import { canonicalFieldElement } from "@/features/zk/proof/publicSignals"
import { jsonResponse } from "./bunServer"
import type { BunServer } from "./bunServer"

const PREFIXED_HEX = /^0x[0-9a-fA-F]{64}$/
const BARE_HEX = /^[0-9a-fA-F]{64}$/
const DECIMAL_FIELD = /^(0|[1-9]\d{0,77})$/

/**
 * The forms a commitment can be stored under. A commitment keeps the form it
 * was registered in (the SDK registers canonical decimal). A bare 64-digit
 * value reads as either form, so every reading is tried, decimal first.
 */
export function commitmentLookupKeys(value: string): string[] | null {
    const keys: string[] = []
    if (DECIMAL_FIELD.test(value)) {
        keys.push(value, BigInt(value).toString(16).padStart(64, "0"))
    }
    if (PREFIXED_HEX.test(value) || BARE_HEX.test(value)) {
        const hex = value.toLowerCase().replace(/^0x/, "")
        keys.push(hex, BigInt(`0x${hex}`).toString())
    }
    return keys.length > 0 ? [...new Set(keys)] : null
}

/**
 * Nullifiers are stored as the proof's first public signal, reduced to the
 * field: canonical decimal.
 * A bare 64-digit value is therefore decimal; hex needs 0x or a letter.
 */
export function nullifierStorageKey(value: string): string | null {
    if (DECIMAL_FIELD.test(value)) return canonicalFieldElement(value)
    if (PREFIXED_HEX.test(value) || BARE_HEX.test(value)) {
        return canonicalFieldElement(`0x${value.replace(/^0x/, "")}`)
    }
    return null
}

// ZK Merkle tree configuration constants
const ZK_MERKLE_TREE_DEPTH = 20
const ZK_MERKLE_TREE_ID = "global"

// Singleton MerkleTreeManager instance
let globalMerkleManager: MerkleTreeManager | null = null
let initializationPromise: Promise<MerkleTreeManager> | null = null
let lastInitializationError: { timestamp: number; error: Error } | null = null
const INITIALIZATION_BACKOFF_MS = 5000
const INIT_TIMEOUT_MS = 30000

let refreshPromise: Promise<MerkleTreeManager> | null = null

/** A manager loaded from the stored tree, within INIT_TIMEOUT_MS. */
function buildManager(): Promise<MerkleTreeManager> {
    let timer: ReturnType<typeof setTimeout> | undefined
    return Promise.race([
        (async () => {
            const db = await Datasource.getInstance()
            const manager = new MerkleTreeManager(
                db.getDataSource(),
                ZK_MERKLE_TREE_DEPTH,
                ZK_MERKLE_TREE_ID,
            )
            await manager.initialize()
            return manager
        })(),
        new Promise<MerkleTreeManager>((_, reject) => {
            timer = setTimeout(() => reject(new Error("Initialization timeout")), INIT_TIMEOUT_MS)
        }),
    ]).finally(() => clearTimeout(timer))
}

/**
 * Get or create the global MerkleTreeManager singleton instance.
 * Lazily initializes on first call to avoid startup overhead.
 * Thread-safe: Prevents concurrent initialization with promise guard.
 */
export async function getMerkleTreeManager(): Promise<MerkleTreeManager> {
    if (globalMerkleManager) {
        return globalMerkleManager
    }

    if (initializationPromise) {
        return await initializationPromise
    }

    if (lastInitializationError) {
        const timeSinceError = Date.now() - lastInitializationError.timestamp
        if (timeSinceError < INITIALIZATION_BACKOFF_MS) {
            log.warn("MerkleTreeManager initialization in backoff period")
            throw new Error(
                "MerkleTreeManager initialization temporarily unavailable. Please retry shortly.",
            )
        }
        lastInitializationError = null
    }

    initializationPromise = buildManager().then(manager => {
        log.info("✅ Global MerkleTreeManager initialized")
        globalMerkleManager = manager
        return manager
    })

    try {
        const result = await initializationPromise
        initializationPromise = null
        return result
    } catch (error) {
        initializationPromise = null
        lastInitializationError = {
            timestamp: Date.now(),
            error: error instanceof Error ? error : new Error(String(error)),
        }
        log.error("MerkleTreeManager initialization failed:", error)
        throw error
    }
}

export async function getFreshMerkleTreeManager(): Promise<MerkleTreeManager> {
    const manager = await getMerkleTreeManager()
    const db = await Datasource.getInstance()
    const dataSource = db.getDataSource()
    const currentState = await getCurrentMerkleTreeState(dataSource)

    if (!currentState) {
        return manager
    }

    const stats = manager.getStats()
    const isStale =
        stats.root !== currentState.rootHash ||
        stats.leafCount !== currentState.leafCount

    if (!isStale) {
        return manager
    }

    // One rebuild at a time: every stale read waits for the one running.
    // Each read starting its own would rebuild the tree once per request.
    if (!refreshPromise) {
        log.warn(
            `[ZK RPC] Refreshing stale MerkleTreeManager singleton: in-memory leafCount=${stats.leafCount}, db leafCount=${currentState.leafCount}`,
        )
        refreshPromise = (async () => {
            const fresh = await buildManager()
            globalMerkleManager = fresh
            return fresh
        })().finally(() => {
            refreshPromise = null
        })
    }
    return await refreshPromise
}

/**
 * Requests the /zk routes serve at once; past it a request is answered 503.
 * A proof read can wait on a tree rebuild, so without a limit a burst of
 * them holds as many connections and DB reads as it likes.
 */
export const ZK_ROUTES_IN_FLIGHT = 16
let zkInFlight = 0

async function limited(serve: () => Promise<Response>): Promise<Response> {
    if (zkInFlight >= ZK_ROUTES_IN_FLIGHT) {
        return jsonResponse({ error: "busy", retryAfterSeconds: 1 }, 503)
    }
    zkInFlight++
    try {
        return await serve()
    } finally {
        zkInFlight--
    }
}

/**
 * Register ZK HTTP GET routes on the server.
 */
export function registerZkRoutes(server: BunServer): void {
    server.get("/zk/merkle-root", () => limited(async () => {
        try {
            const manager = await getFreshMerkleTreeManager()
            const stats = manager.getStats()
            const db = await Datasource.getInstance()
            const dataSource = db.getDataSource()
            const currentState = await getCurrentMerkleTreeState(dataSource)

            return jsonResponse({
                rootHash: currentState?.rootHash || stats.root,
                blockNumber: currentState?.blockNumber || 0,
                leafCount: currentState?.leafCount ?? stats.leafCount,
            })
        } catch (error) {
            log.error("[ZK RPC] Error getting Merkle root:", error)
            return jsonResponse({ error: "Internal server error" }, 500)
        }
    }))

    server.get("/zk/merkle/proof/:commitment", req => limited(async () => {
        try {
            const commitment = req.params.commitment

            if (!commitment) {
                return jsonResponse({ error: "Commitment hash required" }, 400)
            }

            const keys = commitmentLookupKeys(commitment)
            if (!keys) {
                return jsonResponse({ error: "Invalid commitment format: 64 hex digits or canonical decimal" }, 400)
            }

            const merkleManager = await getFreshMerkleTreeManager()
            let proof = null
            for (const key of keys) {
                proof = await merkleManager.getProofForCommitment(key)
                if (proof) break
            }

            if (!proof) {
                return jsonResponse(
                    { error: "Commitment not found in Merkle tree" },
                    404,
                )
            }

            return jsonResponse({
                commitment: commitment,
                proof: {
                    siblings: proof.siblings,
                    pathIndices: proof.pathIndices,
                    root: proof.root,
                    leafIndex: proof.leafIndex,
                },
            })
        } catch (error) {
            log.error("[ZK RPC] Error getting Merkle proof:", error)
            return jsonResponse({ error: "Internal server error" }, 500)
        }
    }))

    server.get("/zk/nullifier/:hash", req => limited(async () => {
        try {
            if (!req.params.hash) {
                return jsonResponse({ error: "Nullifier hash required" }, 400)
            }

            const nullifierHash = nullifierStorageKey(req.params.hash)
            if (!nullifierHash) {
                return jsonResponse({ error: "Invalid nullifier hash format: 64 hex digits or canonical decimal" }, 400)
            }

            const db = await Datasource.getInstance()
            const dataSource = db.getDataSource()
            const nullifierRepo = dataSource.getRepository(UsedNullifier)

            const nullifier = await nullifierRepo.findOne({
                where: { nullifierHash },
            })

            if (!nullifier) {
                return jsonResponse({
                    used: false,
                    nullifierHash,
                })
            }

            return jsonResponse({
                used: true,
                nullifierHash,
                blockNumber: nullifier.blockNumber,
                transactionHash: nullifier.transactionHash,
            })
        } catch (error) {
            log.error("[ZK RPC] Error checking nullifier:", error)
            return jsonResponse({ error: "Internal server error" }, 500)
        }
    }))
}
