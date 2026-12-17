/**
 * Configuration loader.
 *
 * Reads process.env ONCE at startup and returns a deeply-frozen AppConfig.
 * All parsing, defaults, and validation happen here — nowhere else.
 */

import * as dotenv from "dotenv"
import ipaddr from "ipaddr.js"
import { EnvKey } from "./envKeys"
import { parseBoolFlag, parseDurationMs, parseIntSetting } from "./envFlags"
import { DEFAULT_CONFIG } from "./defaults"
import type { AppConfig, ForkScheduleMismatchPolicy } from "./types"
import { validateBuildProvenance, validateExposedUrl } from "./nodeUrl"
import { NODE_VERSION } from "../utilities/nodeVersion"

// Ensure .env is loaded before reading any env vars.
// This must happen here (not in index.ts) because ES module imports
// are hoisted — transitive imports like datasource.ts may call
// Config.getInstance() before index.ts module-level code runs.
dotenv.config()

// --- Parsing helpers ---

function envStr(key: string, fallback: string): string {
    const raw = process.env[key]
    if (raw === undefined || raw === "") return fallback
    return raw
}

function envInt(key: string, fallback: number): number {
    return parseIntSetting(process.env[key]) ?? fallback
}

/**
 * A count setting that must be a plain decimal integer. Anything else set
 * (e.g. "10k", "2.5", "abc") is NaN for the sanity check to refuse, where
 * parseInt would read a prefix or fall back without a word.
 */
function envStrictInt(key: string, fallback: number): number {
    const raw = process.env[key]
    if (raw === undefined || raw.trim() === "") return fallback
    return /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN
}

function envFloat(key: string, fallback: number): number {
    const raw = process.env[key]
    if (raw === undefined || raw === "") return fallback
    const parsed = Number.parseFloat(raw)
    return Number.isNaN(parsed) ? fallback : parsed
}

function envBool(key: string, fallback: boolean): boolean {
    return parseBoolFlag(process.env[key]) ?? fallback
}

function envList(key: string, fallback: string[] = []): string[] {
    const raw = process.env[key]
    if (!raw) return fallback
    return raw
        .split(",")
        .map(s => s.trim())
        .filter(s => s.length > 0)
}

// --- Deep freeze utility ---

function deepFreeze<T extends object>(obj: T): Readonly<T> {
    for (const value of Object.values(obj)) {
        if (value && typeof value === "object" && !Object.isFrozen(value)) {
            deepFreeze(value as object)
        }
    }
    return Object.freeze(obj)
}

// --- Main loader ---

export function loadConfig(): Readonly<AppConfig> {
    const d = DEFAULT_CONFIG

    const serverPort = envInt(EnvKey.SERVER_PORT, d.server.serverPort)
    const prod = envBool(EnvKey.PROD, d.core.prod)
    validateBuildProvenance(NODE_VERSION.commit, prod)
    const serverConfig = {
        serverPort,
        rpcPort: envInt(EnvKey.RPC_PORT, d.server.rpcPort),
        rpcBind: envStr(EnvKey.RPC_BIND, d.server.rpcBind),
        rpcMaxBodyBytes: envInt(
            EnvKey.RPC_MAX_BODY_BYTES,
            d.server.rpcMaxBodyBytes,
        ),
        rpcPeerMaxBodyBytes: envInt(
            EnvKey.RPC_PEER_MAX_BODY_BYTES,
            d.server.rpcPeerMaxBodyBytes,
        ),
        rpcPgPort: envInt(EnvKey.RPC_PG_PORT, d.server.rpcPgPort),
        signalingServerPort: envInt(
            EnvKey.SIGNALING_SERVER_PORT,
            d.server.signalingServerPort,
        ),
        rpcSignalingPort: envInt(
            EnvKey.RPC_SIGNALING_PORT,
            d.server.rpcSignalingPort,
        ),
        mcpServerPort: envInt(EnvKey.MCP_SERVER_PORT, d.server.mcpServerPort),
        rpcMcpPort: envInt(EnvKey.RPC_MCP_PORT, d.server.rpcMcpPort),
        omniPort: envInt(EnvKey.OMNI_PORT, d.server.omniPort),
    }

    const config: AppConfig = {
        server: serverConfig,
        database: {
            host: envStr(EnvKey.PG_HOST, d.database.host),
            port: envInt(EnvKey.PG_PORT, d.database.port),
            user: envStr(EnvKey.PG_USER, d.database.user),
            password: envStr(EnvKey.PG_PASSWORD, d.database.password),
            database: envStr(EnvKey.PG_DATABASE, d.database.database),
            connectTimeoutMs: envInt(
                EnvKey.PG_CONNECT_TIMEOUT_MS,
                d.database.connectTimeoutMs,
            ),
            statementTimeoutMs: envInt(
                EnvKey.PG_STATEMENT_TIMEOUT_MS,
                d.database.statementTimeoutMs,
            ),
            queryTimeoutMs: envInt(
                EnvKey.PG_QUERY_TIMEOUT_MS,
                d.database.queryTimeoutMs,
            ),
            lockTimeoutMs: envInt(
                EnvKey.PG_LOCK_TIMEOUT_MS,
                d.database.lockTimeoutMs,
            ),
            idleTransactionTimeoutMs: envInt(
                EnvKey.PG_IDLE_TX_TIMEOUT_MS,
                d.database.idleTransactionTimeoutMs,
            ),
        },

        core: {
            prod,
            mainLoopSleepTime: envInt(
                EnvKey.MAIN_LOOP_SLEEP_TIME,
                d.core.mainLoopSleepTime,
            ),
            helloRefreshIntervalMs: envInt(
                EnvKey.HELLO_REFRESH_INTERVAL_MS,
                d.core.helloRefreshIntervalMs,
            ),
            rpcFeePercent: envInt(EnvKey.RPC_FEE_PERCENT, d.core.rpcFeePercent),
            rpcFee: envInt(EnvKey.RPC_FEE, d.core.rpcFee),
            networkFee: envInt(EnvKey.NETWORK_FEE, d.core.networkFee),
            burnFee: envInt(EnvKey.BURN_FEE, d.core.burnFee),
            minValidatorStake: envStr(
                EnvKey.MIN_VALIDATOR_STAKE,
                d.core.minValidatorStake,
            ),
            identityFile: envStr(EnvKey.IDENTITY_FILE, d.core.identityFile),
            peerListFile: envStr(EnvKey.PEER_LIST_FILE, d.core.peerListFile),
            exposedUrl: validateExposedUrl(
                envStr(EnvKey.EXPOSED_URL, d.core.exposedUrl),
                prod,
                serverPort,
            ),
            maxMessageSize: envInt(
                EnvKey.MAX_MESSAGE_SIZE,
                d.core.maxMessageSize,
            ),
            consensusCheckInterval: envInt(
                EnvKey.CONSENSUS_CHECK_INTERVAL,
                d.core.consensusCheckInterval,
            ),
            consensusTime: envInt(EnvKey.CONSENSUS_TIME, d.core.consensusTime),
            blockTimestampMinDelta: envInt(
                EnvKey.BLOCK_TIMESTAMP_MIN_DELTA,
                d.core.blockTimestampMinDelta,
            ),
            blockTimestampTolerance: envInt(
                EnvKey.BLOCK_TIMESTAMP_TOLERANCE,
                d.core.blockTimestampTolerance,
            ),
            logLevel: envStr(EnvKey.LOG_LEVEL, d.core.logLevel),
            logsDir: envStr(EnvKey.LOGS_DIR, d.core.logsDir),
            whitelistedIPs: envList(
                EnvKey.WHITELISTED_IPS,
                d.core.whitelistedIPs,
            ),
            whitelistedKeys: envList(
                EnvKey.WHITELISTED_KEYS,
                d.core.whitelistedKeys,
            ),
            trustedProxies: envList(
                EnvKey.TRUSTED_PROXIES,
                d.core.trustedProxies,
            ),
            xffMode: envStr(EnvKey.XFF_MODE, d.core.xffMode),
            rateLimitBlockDurationMs: envInt(
                EnvKey.RATE_LIMIT_BLOCK_DURATION_MS,
                d.core.rateLimitBlockDurationMs,
            ),
            mcpEnabled: envBool(EnvKey.MCP_ENABLED, d.core.mcpEnabled),
            signalingEnabled: envBool(
                EnvKey.SIGNALING_ENABLED,
                d.core.signalingEnabled,
            ),
            signalingRegisterMode: parseSignalingRegisterMode(
                envStr(EnvKey.SIGNALING_REGISTER_MODE, d.core.signalingRegisterMode),
            ),
            restore: envBool(EnvKey.RESTORE, d.core.restore),
            expectedGenesisHash: envStr(
                EnvKey.EXPECTED_GENESIS_HASH,
                d.core.expectedGenesisHash,
            ).toLowerCase(),
            expectedGenesisBlockHash: envStr(
                EnvKey.EXPECTED_GENESIS_BLOCK_HASH,
                d.core.expectedGenesisBlockHash,
            ).toLowerCase(),
            blockWatchdogEnabled: envBool(
                EnvKey.BLOCK_WATCHDOG_ENABLED,
                d.core.blockWatchdogEnabled,
            ),
            blockWatchdogTimeoutSeconds: envInt(
                EnvKey.BLOCK_WATCHDOG_TIMEOUT_SECONDS,
                d.core.blockWatchdogTimeoutSeconds,
            ),
            stallDetectionBlocks: envInt(
                EnvKey.STALL_DETECTION_BLOCKS,
                d.core.stallDetectionBlocks,
            ),
            forkScheduleMismatchPolicy: parseForkScheduleMismatchPolicy(
                envStr(
                    EnvKey.FORK_SCHEDULE_MISMATCH_POLICY,
                    d.core.forkScheduleMismatchPolicy,
                ),
                // Read as getShard reads it: only the exact string switches it on
                process.env[EnvKey.DEMOS_REQUIRE_VALIDATORS] === "true",
            ),
        },

        tlsnotary: {
            enabled: envBool(EnvKey.TLSNOTARY_ENABLED, d.tlsnotary.enabled),
            host: envStr(EnvKey.TLSNOTARY_HOST, d.tlsnotary.host),
            port: envInt(EnvKey.TLSNOTARY_PORT, d.tlsnotary.port),
            signingKey: envStr(
                EnvKey.TLSNOTARY_SIGNING_KEY,
                d.tlsnotary.signingKey,
            ),
            fatal: envBool(EnvKey.TLSNOTARY_FATAL, d.tlsnotary.fatal),
            debug: envBool(EnvKey.TLSNOTARY_DEBUG, d.tlsnotary.debug),
            proxy: envBool(EnvKey.TLSNOTARY_PROXY, d.tlsnotary.proxy),
            disabled: envBool(EnvKey.TLSNOTARY_DISABLED, d.tlsnotary.disabled),
            mode: envStr(EnvKey.TLSNOTARY_MODE, d.tlsnotary.mode),
            maxSentData: envInt(
                EnvKey.TLSNOTARY_MAX_SENT_DATA,
                d.tlsnotary.maxSentData,
            ),
            maxRecvData: envInt(
                EnvKey.TLSNOTARY_MAX_RECV_DATA,
                d.tlsnotary.maxRecvData,
            ),
            autoStart: envBool(
                EnvKey.TLSNOTARY_AUTO_START,
                d.tlsnotary.autoStart,
            ),
            proxyPort: envInt(
                EnvKey.TLSNOTARY_PROXY_PORT,
                d.tlsnotary.proxyPort,
            ),
        },

        omni: {
            enabled: envBool(EnvKey.OMNI_ENABLED, d.omni.enabled),
            port:
                envInt(EnvKey.OMNI_PORT, d.omni.port) ||
                serverConfig.rpcPort + 1,
            fatal: envBool(EnvKey.OMNI_FATAL, d.omni.fatal),
            mode: envStr(EnvKey.OMNI_MODE, d.omni.mode),
            tls: {
                enabled: envBool(EnvKey.OMNI_TLS_ENABLED, d.omni.tls.enabled),
                mode: envStr(EnvKey.OMNI_TLS_MODE, d.omni.tls.mode),
                certPath: envStr(EnvKey.OMNI_CERT_PATH, d.omni.tls.certPath),
                keyPath: envStr(EnvKey.OMNI_KEY_PATH, d.omni.tls.keyPath),
                caPath: envStr(EnvKey.OMNI_CA_PATH, d.omni.tls.caPath),
                minVersion: envStr(
                    EnvKey.OMNI_TLS_MIN_VERSION,
                    d.omni.tls.minVersion,
                ),
            },
            rateLimit: {
                enabled: envBool(
                    EnvKey.OMNI_RATE_LIMIT_ENABLED,
                    d.omni.rateLimit.enabled,
                ),
                maxConnectionsPerIp: envInt(
                    EnvKey.OMNI_MAX_CONNECTIONS_PER_IP,
                    d.omni.rateLimit.maxConnectionsPerIp,
                ),
                maxRequestsPerSecondPerIp: envInt(
                    EnvKey.OMNI_MAX_REQUESTS_PER_SECOND_PER_IP,
                    d.omni.rateLimit.maxRequestsPerSecondPerIp,
                ),
                maxRequestsPerSecondPerIdentity: envInt(
                    EnvKey.OMNI_MAX_REQUESTS_PER_SECOND_PER_IDENTITY,
                    d.omni.rateLimit.maxRequestsPerSecondPerIdentity,
                ),
            },
        },

        l2ps: {
            zkEnabled: envBool(EnvKey.L2PS_ZK_ENABLED, d.l2ps.zkEnabled),
            zkUseMainThread: envBool(
                EnvKey.L2PS_ZK_USE_MAIN_THREAD,
                d.l2ps.zkUseMainThread,
            ),
            settlementProvers: Math.max(
                1,
                envInt(EnvKey.L2PS_SETTLEMENT_PROVERS, d.l2ps.settlementProvers),
            ),
            hashIntervalMs: envInt(
                EnvKey.L2PS_HASH_INTERVAL_MS,
                d.l2ps.hashIntervalMs,
            ),
            aggregationIntervalMs: envInt(
                EnvKey.L2PS_AGGREGATION_INTERVAL_MS,
                d.l2ps.aggregationIntervalMs,
            ),
            minBatchSize: envInt(
                EnvKey.L2PS_MIN_BATCH_SIZE,
                d.l2ps.minBatchSize,
            ),
            maxBatchSize: envInt(
                EnvKey.L2PS_MAX_BATCH_SIZE,
                d.l2ps.maxBatchSize,
            ),
            cleanupAgeMs: envInt(
                EnvKey.L2PS_CLEANUP_AGE_MS,
                d.l2ps.cleanupAgeMs,
            ),
            mempoolMaxExecutedPerSubnet: envInt(
                EnvKey.L2PS_MEMPOOL_MAX_EXECUTED_PER_SUBNET,
                d.l2ps.mempoolMaxExecutedPerSubnet,
            ),
            aggregatorMaxBatchesPerCycle: envInt(
                EnvKey.L2PS_AGGREGATOR_MAX_BATCHES_PER_CYCLE,
                d.l2ps.aggregatorMaxBatchesPerCycle,
            ),
            messagingSendRate: envFloat(
                EnvKey.L2PS_MESSAGING_SEND_RATE,
                d.l2ps.messagingSendRate,
            ),
            messagingSendBurst: envInt(
                EnvKey.L2PS_MESSAGING_SEND_BURST,
                d.l2ps.messagingSendBurst,
            ),
            messagingBacklogShare: envFloat(
                EnvKey.L2PS_MESSAGING_BACKLOG_SHARE,
                d.l2ps.messagingBacklogShare,
            ),
            historyRetentionDays: envInt(
                EnvKey.L2PS_HISTORY_RETENTION_DAYS,
                d.l2ps.historyRetentionDays,
            ),
            historyStorePlaintext: envBool(
                EnvKey.L2PS_HISTORY_STORE_PLAINTEXT,
                d.l2ps.historyStorePlaintext,
            ),
            historyRequireV2: envBool(
                EnvKey.L2PS_HISTORY_REQUIRE_V2,
                d.l2ps.historyRequireV2,
            ),
        },

        metrics: {
            enabled: envBool(EnvKey.METRICS_ENABLED, d.metrics.enabled),
            port: envInt(EnvKey.METRICS_PORT, d.metrics.port),
            host: envStr(EnvKey.METRICS_HOST, d.metrics.host),
            bearerToken: envStr(
                EnvKey.METRICS_BEARER_TOKEN,
                d.metrics.bearerToken,
            ),
        },

        diagnostics: {
            minCpuSpeed: envFloat(
                EnvKey.MIN_CPU_SPEED,
                d.diagnostics.minCpuSpeed,
            ),
            minRam: envFloat(EnvKey.MIN_RAM, d.diagnostics.minRam),
            minDiskSpace: envFloat(
                EnvKey.MIN_DISK_SPACE,
                d.diagnostics.minDiskSpace,
            ),
            diskSpacePath: envStr(
                EnvKey.DISK_SPACE_PATH,
                d.diagnostics.diskSpacePath,
            ),
            minNetworkDownloadSpeed: envFloat(
                EnvKey.MIN_NETWORK_DOWNLOAD_SPEED,
                d.diagnostics.minNetworkDownloadSpeed,
            ),
            minNetworkUploadSpeed: envFloat(
                EnvKey.MIN_NETWORK_UPLOAD_SPEED,
                d.diagnostics.minNetworkUploadSpeed,
            ),
            networkTestFileSize: envFloat(
                EnvKey.NETWORK_TEST_FILE_SIZE,
                d.diagnostics.networkTestFileSize,
            ),
            suggestedCpuSpeed:
                envFloat(
                    EnvKey.SUGGESTED_CPU_SPEED,
                    d.diagnostics.suggestedCpuSpeed,
                ) ||
                envFloat(EnvKey.MIN_CPU_SPEED, d.diagnostics.suggestedCpuSpeed),
            suggestedRam:
                envFloat(EnvKey.SUGGESTED_RAM, d.diagnostics.suggestedRam) ||
                envFloat(EnvKey.MIN_RAM, d.diagnostics.suggestedRam),
            suggestedDiskSpace:
                envFloat(
                    EnvKey.SUGGESTED_DISK_SPACE,
                    d.diagnostics.suggestedDiskSpace,
                ) ||
                envFloat(
                    EnvKey.MIN_DISK_SPACE,
                    d.diagnostics.suggestedDiskSpace,
                ),
            suggestedNetworkDownloadSpeed:
                envFloat(
                    EnvKey.SUGGESTED_NETWORK_DOWNLOAD_SPEED,
                    d.diagnostics.suggestedNetworkDownloadSpeed,
                ) ||
                envFloat(
                    EnvKey.MIN_NETWORK_DOWNLOAD_SPEED,
                    d.diagnostics.suggestedNetworkDownloadSpeed,
                ),
            suggestedNetworkUploadSpeed:
                envFloat(
                    EnvKey.SUGGESTED_NETWORK_UPLOAD_SPEED,
                    d.diagnostics.suggestedNetworkUploadSpeed,
                ) ||
                envFloat(
                    EnvKey.MIN_NETWORK_UPLOAD_SPEED,
                    d.diagnostics.suggestedNetworkUploadSpeed,
                ),
        },

        debug: {
            assertionsEnabled: envBool(
                EnvKey.DEBUG_ASSERTIONS_ENABLED,
                d.debug.assertionsEnabled,
            ),
            storageRootRecompute: envBool(
                EnvKey.DEBUG_STORAGE_ROOT_RECOMPUTE,
                d.debug.storageRootRecompute,
            ),
        },

        identity: {
            githubToken: envStr(EnvKey.GITHUB_TOKEN, d.identity.githubToken),
            discordApiUrl: envStr(
                EnvKey.DISCORD_API_URL,
                d.identity.discordApiUrl,
            ),
            discordBotToken: envStr(
                EnvKey.DISCORD_BOT_TOKEN,
                d.identity.discordBotToken,
            ),
            humanPassportApiUrl: envStr(
                EnvKey.HUMAN_PASSPORT_API_URL,
                d.identity.humanPassportApiUrl,
            ),
            humanPassportScorerId: envStr(
                EnvKey.HUMAN_PASSPORT_SCORER_ID,
                d.identity.humanPassportScorerId,
            ),
            humanPassportApiKey: envStr(
                EnvKey.HUMAN_PASSPORT_API_KEY,
                d.identity.humanPassportApiKey,
            ),
            nomisApiBaseUrl: envStr(
                EnvKey.NOMIS_API_BASE_URL,
                d.identity.nomisApiBaseUrl,
            ),
            nomisDefaultScoreType: envInt(
                EnvKey.NOMIS_DEFAULT_SCORE_TYPE,
                d.identity.nomisDefaultScoreType,
            ),
            nomisDefaultDeadlineOffsetSeconds: envInt(
                EnvKey.NOMIS_DEFAULT_DEADLINE_OFFSET_SECONDS,
                d.identity.nomisDefaultDeadlineOffsetSeconds,
            ),
            nomisApiKey: envStr(EnvKey.NOMIS_API_KEY, d.identity.nomisApiKey),
            nomisClientId: envStr(
                EnvKey.NOMIS_CLIENT_ID,
                d.identity.nomisClientId,
            ),
            nomisApiTimeoutMs: envInt(
                EnvKey.NOMIS_API_TIMEOUT_MS,
                d.identity.nomisApiTimeoutMs,
            ),
            etherscanApiKey: envStr(
                EnvKey.ETHERSCAN_API_KEY,
                d.identity.etherscanApiKey,
            ),
            heliusApiKey: envStr(
                EnvKey.HELIUS_API_KEY,
                d.identity.heliusApiKey,
            ),
            rapidApiKey: envStr(EnvKey.RAPID_API_KEY, d.identity.rapidApiKey),
            rapidApiHost: envStr(
                EnvKey.RAPID_API_HOST,
                d.identity.rapidApiHost,
            ),
            solanaRpc: envStr(EnvKey.SOLANA_RPC, d.identity.solanaRpc),
            validatorSolanaRpcs: envStr(
                EnvKey.VALIDATOR_SOLANA_RPCS,
                d.identity.validatorSolanaRpcs,
            ),
            zkAttestationPoints: envInt(
                EnvKey.ZK_ATTESTATION_POINTS,
                d.identity.zkAttestationPoints,
            ),
        },

        bridges: {
            rubicApiReferrerAddress: envStr(
                EnvKey.RUBIC_API_REFERRER_ADDRESS,
                d.bridges.rubicApiReferrerAddress,
            ),
            rubicApiIntegratorAddress: envStr(
                EnvKey.RUBIC_API_INTEGRATOR_ADDRESS,
                d.bridges.rubicApiIntegratorAddress,
            ),
        },

        ipfs: {
            swarmPort: envInt(EnvKey.IPFS_SWARM_PORT, d.ipfs.swarmPort),
            apiPort: envInt(EnvKey.IPFS_API_PORT, d.ipfs.apiPort),
        },

        gossip: {
            enabled: envBool(EnvKey.GOSSIP_ENABLED, d.gossip.enabled),
            port: envInt(EnvKey.GOSSIP_PORT, d.gossip.port),
            heightsIntervalMs: envInt(
                EnvKey.GOSSIP_HEIGHTS_INTERVAL,
                d.gossip.heightsIntervalMs,
            ),
            keyFile: envStr(EnvKey.GOSSIP_KEY_FILE, d.gossip.keyFile),
            ipcConnectTimeoutMs:
                parseDurationMs(
                    process.env[EnvKey.GOSSIP_IPC_CONNECT_TIMEOUT_MS],
                ) ?? d.gossip.ipcConnectTimeoutMs,
        },

        outbound: {
            xmEnabled: envBool(EnvKey.XM_ENABLED, d.outbound.xmEnabled),
            demosWorkEnabled: envBool(
                EnvKey.DEMOSWORK_ENABLED,
                d.outbound.demosWorkEnabled,
            ),
            web2Enabled: envBool(EnvKey.WEB2_ENABLED, d.outbound.web2Enabled),
            xmRpcAllowlist: envList(
                EnvKey.XM_RPC_ALLOWLIST,
                d.outbound.xmRpcAllowlist,
            ),
            web2MaxResponseBytes: envInt(
                EnvKey.WEB2_MAX_RESPONSE_BYTES,
                d.outbound.web2MaxResponseBytes,
            ),
            web2SessionTtlMs: envInt(
                EnvKey.WEB2_SESSION_TTL_MS,
                d.outbound.web2SessionTtlMs,
            ),
            web2InsecureTls: envBool(
                EnvKey.WEB2_INSECURE_TLS,
                d.outbound.web2InsecureTls,
            ),
            web2MaxInflightPerCaller: envStrictInt(
                EnvKey.WEB2_MAX_INFLIGHT_PER_CALLER,
                d.outbound.web2MaxInflightPerCaller,
            ),
            web2MaxFetchesPerMinutePerCaller: envStrictInt(
                EnvKey.WEB2_MAX_FETCHES_PER_MINUTE_PER_CALLER,
                d.outbound.web2MaxFetchesPerMinutePerCaller,
            ),
            web2MaxBytesPerHourPerCaller: envStrictInt(
                EnvKey.WEB2_MAX_BYTES_PER_HOUR_PER_CALLER,
                d.outbound.web2MaxBytesPerHourPerCaller,
            ),
            web2MaxInflightTotal: envStrictInt(
                EnvKey.WEB2_MAX_INFLIGHT_TOTAL,
                d.outbound.web2MaxInflightTotal,
            ),
            web2MaxSessionsPerCaller: envStrictInt(
                EnvKey.WEB2_MAX_SESSIONS_PER_CALLER,
                d.outbound.web2MaxSessionsPerCaller,
            ),
            web2MaxSessionsTotal: envStrictInt(
                EnvKey.WEB2_MAX_SESSIONS_TOTAL,
                d.outbound.web2MaxSessionsTotal,
            ),
            tlsnotaryAllowedPorts: envList(
                EnvKey.TLSNOTARY_ALLOWED_PORTS,
                d.outbound.tlsnotaryAllowedPorts.map(String),
            ).map(Number),
            tlsnotaryAllowPrivateTargets: envBool(
                EnvKey.TLSNOTARY_ALLOW_PRIVATE_TARGETS,
                d.outbound.tlsnotaryAllowPrivateTargets,
            ),
        },
    }

    if (config.core.prod && config.debug.assertionsEnabled) {
        throw new Error(
            "[config] DEBUG_ASSERTIONS_ENABLED is refused with PROD=true; " +
                "set DEBUG_ASSERTIONS_ENABLED=false before starting a production validator",
        )
    }

    assertConsensusTimingSane(config)
    assertL2psLimitsSane(config)
    assertRpcLimitsSane(config)
    assertGossipSane(config)
    assertOutboundSane(config)

    return deepFreeze(config)
}

function parseSignalingRegisterMode(raw: string): "transitional" | "strict" {
    if (raw === "transitional" || raw === "strict") return raw
    throw new Error(`[config] SIGNALING_REGISTER_MODE must be "transitional" or "strict" (got "${raw}")`)
}

/**
 * An unrecognised policy must stop the node: falling back to a default would
 * silently give an operator who typed "abstian" the opposite of what they meant.
 *
 * `warn` is for devnets and testnets. A mainnet validator (the one setting
 * that marks it, DEMOS_REQUIRE_VALIDATORS=true) that kept voting on another
 * fork schedule inside the pre-activation window would sign blocks its
 * peers reject at the activation height, so the pair is refused.
 */
function parseForkScheduleMismatchPolicy(
    raw: string,
    requireValidators: boolean,
): ForkScheduleMismatchPolicy {
    const value = raw.trim().toLowerCase()
    if (value === "warn" && requireValidators) {
        throw new Error(
            "[config] FORK_SCHEDULE_MISMATCH_POLICY=warn is for devnets and testnets; " +
                "a mainnet validator (DEMOS_REQUIRE_VALIDATORS=true) runs abstain",
        )
    }
    if (value === "abstain" || value === "warn") return value
    throw new Error(
        `[config] FORK_SCHEDULE_MISMATCH_POLICY must be "abstain" or "warn" (got "${raw}")`,
    )
}

/**
 * Reject nonsensical block-timing configuration before the node starts.
 *
 * These values feed `verifyBlock` acceptance directly, so a node running with
 * out-of-range settings silently disagrees with its peers on otherwise valid
 * blocks. Failing at startup turns that into an obvious misconfiguration
 * instead of an intermittent fork.
 *
 * Note this only bounds the values — it does not make them chain-defined.
 * Timestamp policy still comes from node-local env rather than genesis, so
 * operators must keep BLOCK_TIMESTAMP_* identical across validators.
 */
function assertConsensusTimingSane(config: AppConfig): void {
    const { blockTimestampMinDelta, blockTimestampTolerance } = config.core
    const { blockWatchdogEnabled, blockWatchdogTimeoutSeconds } = config.core
    const problems: string[] = []

    if (
        !Number.isInteger(blockTimestampMinDelta) ||
        blockTimestampMinDelta < 1
    ) {
        problems.push(
            `BLOCK_TIMESTAMP_MIN_DELTA must be an integer >= 1 (got ${blockTimestampMinDelta})`,
        )
    }
    if (
        !Number.isInteger(blockTimestampTolerance) ||
        blockTimestampTolerance < 0
    ) {
        problems.push(
            `BLOCK_TIMESTAMP_TOLERANCE must be an integer >= 0 (got ${blockTimestampTolerance})`,
        )
    }
    if (
        blockWatchdogEnabled &&
        (!Number.isInteger(blockWatchdogTimeoutSeconds) ||
            blockWatchdogTimeoutSeconds <= 0)
    ) {
        problems.push(
            `BLOCK_WATCHDOG_TIMEOUT_SECONDS must be an integer > 0 when the watchdog is enabled (got ${blockWatchdogTimeoutSeconds})`,
        )
    }

    if (problems.length > 0) {
        throw new Error(
            `[config] invalid consensus timing configuration:\n  - ${problems.join("\n  - ")}`,
        )
    }
}

/**
 * A cap or lifetime of 0 or less would refuse every web2 response or expire
 * every session at once, a fetch cap of 0 would refuse every web2 fetch and a
 * session cap of 0 every web2 create; a bad port would silently allow nothing. Skipping certificate checks is a
 * dev setting and must not reach a production node.
 */
function assertOutboundSane(config: AppConfig): void {
    const o = config.outbound
    const problems: string[] = []
    if (!Number.isInteger(o.web2MaxResponseBytes) || o.web2MaxResponseBytes <= 0) {
        problems.push(
            `WEB2_MAX_RESPONSE_BYTES must be an integer > 0 (got ${o.web2MaxResponseBytes})`,
        )
    }
    if (!Number.isInteger(o.web2SessionTtlMs) || o.web2SessionTtlMs <= 0) {
        problems.push(
            `WEB2_SESSION_TTL_MS must be an integer > 0 (got ${o.web2SessionTtlMs})`,
        )
    }
    const web2Caps: [string, number][] = [
        [EnvKey.WEB2_MAX_INFLIGHT_PER_CALLER, o.web2MaxInflightPerCaller],
        [
            EnvKey.WEB2_MAX_FETCHES_PER_MINUTE_PER_CALLER,
            o.web2MaxFetchesPerMinutePerCaller,
        ],
        [
            EnvKey.WEB2_MAX_BYTES_PER_HOUR_PER_CALLER,
            o.web2MaxBytesPerHourPerCaller,
        ],
        [EnvKey.WEB2_MAX_INFLIGHT_TOTAL, o.web2MaxInflightTotal],
        [EnvKey.WEB2_MAX_SESSIONS_PER_CALLER, o.web2MaxSessionsPerCaller],
        [EnvKey.WEB2_MAX_SESSIONS_TOTAL, o.web2MaxSessionsTotal],
    ]
    for (const [key, value] of web2Caps) {
        if (!Number.isSafeInteger(value) || value <= 0) {
            problems.push(
                `${key} must be an integer > 0 (got ${process.env[key] ?? value})`,
            )
        }
    }
    const badPorts = o.tlsnotaryAllowedPorts.filter(
        p => !Number.isInteger(p) || p < 1 || p > 65535,
    )
    if (badPorts.length > 0) {
        problems.push(
            `TLSNOTARY_ALLOWED_PORTS must list ports 1..65535 (got ${process.env[EnvKey.TLSNOTARY_ALLOWED_PORTS]})`,
        )
    }
    if (o.web2InsecureTls && config.core.prod) {
        problems.push("WEB2_INSECURE_TLS is a dev setting and is refused with PROD=true")
    }
    if (o.tlsnotaryAllowPrivateTargets && config.core.prod) {
        problems.push("TLSNOTARY_ALLOW_PRIVATE_TARGETS is a dev setting and is refused with PROD=true")
    }
    if (problems.length > 0) {
        throw new Error(
            `[config] invalid outbound request configuration:\n  - ${problems.join("\n  - ")}`,
        )
    }
}

/**
 * A non-positive IPC connect timeout fails every sidecar launch before the
 * child can bind its socket, so gossip would stay degraded forever with a log
 * that blames IPC instead of the setting.
 */
function assertGossipSane(config: AppConfig): void {
    const { ipcConnectTimeoutMs } = config.gossip
    if (!Number.isInteger(ipcConnectTimeoutMs) || ipcConnectTimeoutMs <= 0) {
        throw new Error(
            `[config] GOSSIP_IPC_CONNECT_TIMEOUT_MS must be an integer > 0 in milliseconds, or a number with ms, s or m (got ${process.env[EnvKey.GOSSIP_IPC_CONNECT_TIMEOUT_MS]})`,
        )
    }
}

/**
 * Most batches one aggregation cycle may build for a subnet. Each cycle reads
 * that many batches' worth of rows at once, so an unbounded value brings back
 * the whole-backlog read the backlog cap exists to prevent.
 */
const MAX_BATCHES_PER_CYCLE_LIMIT = 100

/**
 * Each settlement prover takes a core and about 1 GB while it proves; past
 * this a typo starves the node it runs on instead of speeding it up.
 */
export const MAX_SETTLEMENT_PROVERS = 16

/**
 * Reject L2PS backlog and relay limits that would wedge a subnet or silently
 * switch a protection off.
 */
function assertL2psLimitsSane(config: AppConfig): void {
    const { mempoolMaxExecutedPerSubnet: cap, minBatchSize, aggregatorMaxBatchesPerCycle: batches } = config.l2ps
    const { messagingSendRate: rate, messagingSendBurst: burst, messagingBacklogShare: share } = config.l2ps
    const problems: string[] = []

    // A negative cap reads as "off" to the guard, which is only meant to be
    // asked for with 0.
    if (cap < 0) {
        problems.push(`L2PS_MEMPOOL_MAX_EXECUTED_PER_SUBNET must be 0 (no limit) or positive (got ${cap})`)
    }
    // A subnet's backlog is only batched once it holds the minimum batch size.
    // A cap below that refuses new transactions before the aggregator will
    // touch the ones already accepted, so the subnet would stop for good.
    if (cap > 0 && cap < minBatchSize) {
        problems.push(
            `L2PS_MEMPOOL_MAX_EXECUTED_PER_SUBNET (${cap}) is below L2PS_MIN_BATCH_SIZE (${minBatchSize}): ` +
                "a subnet would fill up before its first batch could form. " +
                "Raise the cap to at least the minimum batch size, or set it to 0 to disable the limit.",
        )
    }
    if (config.l2ps.settlementProvers > MAX_SETTLEMENT_PROVERS) {
        problems.push(
            `L2PS_SETTLEMENT_PROVERS must be at most ${MAX_SETTLEMENT_PROVERS} (got ${config.l2ps.settlementProvers})`,
        )
    }
    if (batches > MAX_BATCHES_PER_CYCLE_LIMIT) {
        problems.push(
            `L2PS_AGGREGATOR_MAX_BATCHES_PER_CYCLE must be at most ${MAX_BATCHES_PER_CYCLE_LIMIT} (got ${batches})`,
        )
    }
    if (rate < 0) {
        problems.push(`L2PS_MESSAGING_SEND_RATE must be 0 (no limit) or positive (got ${rate})`)
    }
    if (rate > 0 && burst < 1) {
        problems.push(`L2PS_MESSAGING_SEND_BURST must be at least 1 while a send rate is set (got ${burst})`)
    }
    if (!(share > 0 && share <= 1)) {
        problems.push(`L2PS_MESSAGING_BACKLOG_SHARE must be above 0 and at most 1 (got ${share})`)
    }

    // Not an error: the guard raises the messaging share to one batch so a
    // message-only subnet can still drain, but the operator asked for less.
    if (cap > 0 && cap >= minBatchSize && Math.floor(cap * share) < minBatchSize) {
        console.warn(
            `[config] L2PS_MESSAGING_BACKLOG_SHARE (${share}) of L2PS_MEMPOOL_MAX_EXECUTED_PER_SUBNET (${cap}) is below ` +
                `L2PS_MIN_BATCH_SIZE (${minBatchSize}); the messaging share was raised to the batch minimum.`,
        )
    }

    if (problems.length > 0) {
        throw new Error(`[config] invalid L2PS configuration:\n  - ${problems.join("\n  - ")}`)
    }
}

/**
 * Reject request-size, block-duration and trusted-proxy settings that would
 * switch a protection off or make peer traffic fail.
 */
function assertRpcLimitsSane(config: AppConfig): void {
    const { rpcMaxBodyBytes: publicMax, rpcPeerMaxBodyBytes: peerMax } = config.server
    const blockMs = config.core.rateLimitBlockDurationMs
    const problems: string[] = []

    if (!Number.isInteger(publicMax) || publicMax <= 0) {
        problems.push(`RPC_MAX_BODY_BYTES must be a positive integer (got ${publicMax})`)
    }
    // Peers share the public port; a lower peer ceiling would cut off the
    // public limit as well, since the server enforces the larger of the two.
    if (!Number.isInteger(peerMax) || peerMax < publicMax) {
        problems.push(
            `RPC_PEER_MAX_BODY_BYTES (${peerMax}) must be an integer not below RPC_MAX_BODY_BYTES (${publicMax})`,
        )
    }
    // A zero or negative duration makes a block expire as it is set, which is
    // the same as having no block at all.
    if (!Number.isInteger(blockMs) || blockMs <= 0) {
        problems.push(`RATE_LIMIT_BLOCK_DURATION_MS must be a positive integer (got ${blockMs})`)
    }
    // TRUSTED_PROXIES lists proxies only; prefix length 0 matches every
    // address. Plain addresses and unreadable entries are left to the rate
    // limiter, which logs and skips the unreadable ones.
    for (const entry of config.core.trustedProxies) {
        let bits: number | undefined
        try {
            bits = ipaddr.parseCIDR(entry)[1]
        } catch {
            continue
        }
        if (bits === 0) {
            problems.push(
                `TRUSTED_PROXIES entry "${entry}" has prefix length 0 and matches every address; list the proxies' own addresses`,
            )
        }
    }

    if (problems.length > 0) {
        throw new Error(`[config] invalid RPC limits:\n  - ${problems.join("\n  - ")}`)
    }
}
