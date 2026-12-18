#!/usr/bin/env bash
# Runs the consensus, block-validation and fork suites, one file per process:
# bun shares module mocks across files in one run, and the jest suites depend
# on jest.mock, so each file runs under the runner it was written for.
set -uo pipefail
cd "$(dirname "$0")/.."

SUITE_DIRS=(src/libs/consensus src/libs/blockchain/validation src/forks)
# Single files outside SUITE_DIRS that guard consensus, boot, launch and logging
# safety. A listed file that is gone fails its run instead of dropping out
# silently
SUITE_FILES=(
    scripts/check-secret-logs.test.ts
    scripts/launch-go-no-go.committee.test.ts
    scripts/launch-go-no-go.test.ts
    scripts/launch-go-no-go.snapshot.test.ts
    scripts/launch-go-no-go.plan.test.ts
    scripts/launch-go-no-go.bots.test.ts
    scripts/launch-go-no-go.prover.test.ts
    scripts/launch-height1-check.test.ts
    scripts/node-doctor.test.ts
    scripts/validator.test.ts
    scripts/validator-prove-signing.test.ts
    src/config/loader.debugAssertions.test.ts
    docs/runbooks/dormant-mode.test.ts
    src/config/loader.forkSchedulePolicy.test.ts
    src/config/loader.gossip.test.ts
    src/config/loader.logsDir.test.ts
    src/config/loader.outbound.test.ts
    src/config/loader.rapidApi.test.ts
    src/config/loader.signalingRegisterMode.test.ts
    src/config/mainnetParameters.test.ts
    src/config/proxyChecks.test.ts
    src/libs/crypto/keyErrorLogging.test.ts
    src/features/tlsnotary/proxyToken.test.ts
    src/features/tlsnotary/proxyRelay.test.ts
    src/features/tlsnotary/relayTarget.test.ts
    src/features/tlsnotary/notaryUnreachable.test.ts
    src/features/tlsnotary/tokenCreate.test.ts
    src/features/web2/proxy/Proxy.relayedHeaders.test.ts
    src/features/web2/proxy/Proxy.nodeTarget.test.ts
    src/features/metrics/MetricsServer.auth.test.ts
    src/libs/network/nodeAddresses.test.ts
    src/libs/l2ps/l2psAggregatorChainId.test.ts
    src/libs/tlsnotary/identityPolicy.test.ts
    src/features/web2/proxy/Proxy.concurrency.test.ts
    src/features/metrics/dbProbe.test.ts
    src/features/metrics/MetricsCollector.dbProbe.test.ts
    src/config/nodeUrl.test.ts
    src/features/metrics/MetricsCollector.peerInfo.test.ts
    src/features/InstantMessagingProtocol/signalingServer/chainWriteBudget.test.ts
    src/features/InstantMessagingProtocol/signalingServer/signalingServer.test.ts
    src/features/InstantMessagingProtocol/signalingServer/signalingServer.limits.test.ts
    src/features/InstantMessagingProtocol/signalingServer/signalingServer.register.test.ts
    src/features/InstantMessagingProtocol/signalingServer/startSignaling.test.ts
    src/libs/blockchain/blockApplyAtomicity.test.ts
    src/libs/blockchain/blockCommitOutcome.test.ts
    src/libs/blockchain/blockRowStorable.test.ts
    src/libs/blockchain/chainBlocks.storedHead.test.ts
    src/libs/blockchain/gappedNonces.test.ts
    src/libs/network/endpointValidation.confirmGate.test.ts
    src/libs/omniprotocol/transport/MessageFramer.unsolicited.test.ts
    src/libs/omniprotocol/transport/PeerConnection.unsolicited.test.ts
    src/libs/omniprotocol/protocol/handlers/sync.getMempool.test.ts
    src/libs/peer/peerReplyBound.test.ts
    src/libs/network/boundedJson.test.ts
    src/libs/network/clientJsonNames.test.ts
    src/libs/network/clientJsonMembers.test.ts
    src/libs/omniprotocol/transport/MessageFramer.retained.test.ts
    src/libs/omniprotocol/transport/MessageFramer.requestCharge.test.ts
    src/libs/omniprotocol/transport/ConnectionPool.capEviction.test.ts
    src/libs/blockchain/chainTransactions.insert.test.ts
    src/libs/blockchain/chainTransactions.status.test.ts
    src/libs/blockchain/droppedTransactions.test.ts
    src/libs/blockchain/readPage.test.ts
    src/libs/blockchain/finality/commitments.test.ts
    src/libs/blockchain/finality/requesterFixtures.test.ts
    src/libs/blockchain/finality/storageHistory.test.ts
    src/libs/blockchain/finality/storageRecord.test.ts
    src/libs/blockchain/finality/storageRoot.test.ts
    src/libs/blockchain/finality/validatorSet.test.ts
    src/libs/blockchain/finality/verify.test.ts
    src/libs/blockchain/gcr/gcr_routines/GCRAtomicStorageRoutines.test.ts
    src/libs/blockchain/gcr/gcr_routines/GCRStorageProgramRoutines.granular.test.ts
    src/libs/blockchain/gcr/gcr_routines/GCRStorageProgramRoutines.recreate.test.ts
    src/libs/blockchain/gcr/gcr_routines/hashGCR.storageRoot.test.ts
    src/libs/blockchain/gcr/gcr_routines/routines/zkRoutines.test.ts
    src/libs/blockchain/gcr/gcr_routines/routines/zkEnrollmentBinding.test.ts
    src/libs/blockchain/gcr/handleGCR.atomic.test.ts
    src/libs/blockchain/gcr/handleGCR.failedTx.test.ts
    src/libs/blockchain/gcr/handleGCR.identityRollback.test.ts
    src/libs/blockchain/gcr/handleGCR.keyRefusal.test.ts
    src/libs/blockchain/gcr/handleGCR.l2psSettlement.test.ts
    src/libs/blockchain/gcr/handleGCR.nativeValue.test.ts
    src/libs/blockchain/gcr/gcr_routines/routines/identityCarryover.test.ts
    src/libs/blockchain/gcr/gcr_routines/routines/identityContextKeys.test.ts
    src/libs/blockchain/gcr/handleGCR.nonceIntegrity.test.ts
    src/libs/blockchain/gcr/handleGCR.supply.test.ts
    src/libs/blockchain/gcr/handleGCR.tlsnOnchain.test.ts
    src/libs/blockchain/gcr/stagedWrites.test.ts
    src/libs/blockchain/gcr/storageLeafWrite.test.ts
    src/libs/blockchain/gcr/storableRows.test.ts
    src/libs/blockchain/gcr/gcr.balanceOrThrow.test.ts
    src/libs/blockchain/mempool.balanceCheck.test.ts
    src/libs/network/mergeQueue.test.ts
    src/libs/blockchain/mempool.caps.test.ts
    src/libs/blockchain/mempool.seatGossip.test.ts
    src/libs/blockchain/mempool.nonceIntegrity.test.ts
    src/libs/blockchain/mempool.editBinding.test.ts
    src/libs/blockchain/mempool.identityAdmission.test.ts
    src/libs/blockchain/mempool.xmSignerWorker.test.ts
    src/libs/blockchain/mempool.nextBlockRef.test.ts
    src/libs/blockchain/mempool.receive.test.ts
    src/libs/blockchain/mempool.rowLimits.test.ts
    src/libs/blockchain/mempool.tlsnAdmission.test.ts
    src/libs/blockchain/mempool.txTypes.test.ts
    src/libs/blockchain/nodeTxNonce.test.ts
    src/libs/blockchain/referenceBlockWindow.test.ts
    src/libs/blockchain/routines/Sync.bootSync.test.ts
    src/libs/blockchain/routines/Sync.mergePeerlist.test.ts
    src/libs/blockchain/routines/Sync.orphanRollback.test.ts
    src/libs/blockchain/routines/Sync.verification.test.ts
    src/libs/blockchain/routines/Sync.signerBoundary.test.ts
    src/libs/blockchain/validation/verifyBlock.test.ts
    src/libs/blockchain/validation/verifyBlock.crypto.test.ts
    src/libs/blockchain/validation/signerRule.test.ts
    src/libs/blockchain/routines/syncVerification.test.ts
    src/libs/blockchain/routines/validateTransaction.feeBalance.test.ts
    src/libs/blockchain/routines/validateTransaction.fees.test.ts
    src/libs/blockchain/routines/validateTransaction.gasless.test.ts
    src/libs/blockchain/routines/validateTransaction.nonNativeBalance.test.ts
    src/libs/blockchain/routines/validateTransaction.nonceWindow.test.ts
    src/libs/blockchain/routines/validateTransaction.valueRules.test.ts
    src/libs/blockchain/routines/validatorsManagement.proofAgreement.test.ts
    src/libs/blockchain/routines/validatorsManagement.typecheck.test.ts
    tests/staking/challengeEvidenceAgreement.test.ts
    src/libs/blockchain/sdkTypes.typecheck.test.ts
    src/libs/communications/broadcastManager.commit.test.ts
    src/libs/communications/broadcastManager.syncData.test.ts
    src/libs/consensus/v2/types/secretaryManager.timeout.test.ts
    src/libs/consensus/v2/types/secretaryManager.silentSecretary.test.ts
    src/libs/consensus/v2/types/secretaryManager.phaseReply.test.ts
    src/libs/crypto/canonicalJson.test.ts
    src/libs/debug/nonceTrace.test.ts
    src/libs/gossip/GossipManager.lifecycle.test.ts
    src/libs/gossip/blockValidator.test.ts
    src/libs/gossip/validatorVerdicts.test.ts
    sidecar/src/blockPolicy.test.js
    src/libs/gossip/inflight.test.ts
    src/libs/gossip/heightsValidator.test.ts
    sidecar/src/sourceBudget.test.js
    sidecar/src/verdicts.test.js
    src/libs/gossip/sidecarHealth.test.ts
    src/libs/gossip/sidecarLimits.test.ts
    src/libs/gossip/txPublishPeers.test.ts
    src/libs/crypto/merkle/rfc6962.test.ts
    src/libs/crypto/merkle/sparse.test.ts
    src/libs/identity/foreignSignature.test.ts
    src/libs/identity/signingRecord.test.ts
    src/libs/identity/tools/twitter.request.test.ts
    src/libs/identity/web2Unlink.test.ts
    src/libs/identity/xmSignature.parity.test.ts
    src/libs/network/broadcastDisposition.test.ts
    src/libs/network/broadcastReferenceWindow.test.ts
    src/libs/network/consensusSenderCase.test.ts
    src/libs/network/demosWorkScript.execute.test.ts
    src/libs/network/endpointValidation.admissionReason.test.ts
    src/libs/network/handlers/atomicWorkHandlers.test.ts
    src/libs/network/handlers/blockHandlers.test.ts
    src/libs/network/handlers/getAddressInfo.test.ts
    src/libs/network/handlers/getMempool.test.ts
    src/libs/network/handlers/getTxByHash.test.ts
    src/libs/network/handlers/tlsnotaryGetInfo.test.ts
    src/libs/network/handlers/getDomainProof.test.ts
    src/libs/abstraction/web2/domainFetchDeadline.test.ts
    src/libs/network/handlers/requestTlsnProxy.test.ts
    src/libs/network/helloGenesisGate.test.ts
    src/libs/network/manageConsensusRoutines.commitLock.test.ts
    src/libs/network/manageConsensusRoutines.committed.test.ts
    src/libs/network/manageConsensusRoutines.txSet.test.ts
    src/libs/network/manageConsensusRoutines.phaseReply.test.ts
    src/libs/network/mempoolRpcAdmission.test.ts
    src/libs/network/zkMerkle.refresh.test.ts
    src/libs/network/outboundEntryGate.test.ts
    src/features/multichain/XMDispatcher.test.ts
    src/features/multichain/XMDispatcher.logs.test.ts
    src/libs/network/peerlistAnonymous.test.ts
    src/libs/network/peerlistDialSlots.test.ts
    src/libs/network/proposeBlockHashSender.test.ts
    src/libs/network/rateLimiter.loopback.test.ts
    src/libs/network/rpcGossipSize.test.ts
    src/libs/network/serverRpcSeatIntakeLocal.test.ts
    src/libs/network/routines/nodecalls/finalityProofCalls.test.ts
    src/libs/network/routines/nodecalls/getFinalizedHead.test.ts
    src/libs/network/routines/nodecalls/getParticipantEnrollmentProof.test.ts
    src/libs/network/routines/nodecalls/getTxsByHashes.test.ts
    src/libs/network/routines/nodecalls/pageReads.test.ts
    src/libs/network/routines/nodecalls/readApi.test.ts
    src/libs/network/routines/nodecalls/requesterFixtures.head.test.ts
    src/libs/network/routines/nodecalls/requesterFixtures.status.test.ts
    src/libs/network/routines/transactions/demosWork/scriptLimits.test.ts
    src/libs/network/rpcEditBinding.test.ts
    src/libs/network/web2BroadcastReplay.test.ts
    src/libs/omniprotocol/integration/BaseAdapter.test.ts
    src/libs/omniprotocol/integration/omniEndpoint.test.ts
    src/libs/omniprotocol/peerAuthBinding.test.ts
    src/libs/omniprotocol/peerLiveness.test.ts
    src/libs/omniprotocol/protocol/handlers/identityConfirmLimit.test.ts
    src/libs/omniprotocol/protocol/handlers/sync.mempoolSync.test.ts
    src/libs/omniprotocol/protocol/handlers/control.nodeCall.test.ts
    src/libs/omniprotocol/protocol/handlers/l2psGeneric.test.ts
    src/libs/omniprotocol/ratelimit/dailyBudget.test.ts
    src/libs/peer/peerReplyLimit.test.ts
    src/libs/peer/routines/anchorPairing.test.ts
    src/libs/omniprotocol/server/preauthLimits.test.ts
    src/libs/omniprotocol/transport/ConnectionPool.connectTimeout.test.ts
    src/libs/omniprotocol/transport/ConnectionPool.perPeerCap.test.ts
    src/libs/omniprotocol/transport/preauthBuffering.test.ts
    src/libs/omniprotocol/transport/MessageFramer.test.ts
    src/libs/peer/helloIdentityCase.test.ts
    src/libs/peer/peerAddressVerification.test.ts
    src/libs/peer/helloReplyPeerlist.test.ts
    src/libs/peer/routines/checkOfflinePeers.test.ts
    src/libs/peer/routines/peerBootstrap.test.ts
    src/libs/peer/syncClaims.test.ts
    src/libs/tlsnotary/broadcastChecks.test.ts
    src/libs/tlsnotary/httpTranscript.test.ts
    src/libs/tlsnotary/storedPresentation.test.ts
    src/libs/tlsnotary/tlsnOnchainPg.test.ts
    src/libs/tlsnotary/tlsnVerifiedIdentity.test.ts
    src/libs/tlsnotary/wasmVerifier.test.ts
    src/libs/utils/clockProbe.test.ts
    src/libs/utils/keyMaker.test.ts
    src/model/datasource.test.ts
    src/model/dbPreflight.test.ts
    src/utilities/nodeVersion.test.ts
    src/utilities/shutdownExitStatus.test.ts
    src/utilities/tui/CategorizedLogger.level.test.ts
    src/utilities/tui/LegacyLoggerAdapter.tags.test.ts
    src/utilities/tui/LegacyLoggerAdapter.tail.test.ts
    src/utilities/tui/TUIManager.tags.test.ts
    testing/monitoring/metricsExposure.test.ts
    testing/consensus/forkScheduleAbstainRoutine.test.ts
    testing/forks/disableForkMachineryFlag.test.ts
    testing/forks/governanceTxHash.test.ts
    testing/forks/loadForkConfig.test.ts
    testing/forks/web2ProofBindingWiring.test.ts
    testing/genesis/acceptedForkSchedule.test.ts
    testing/genesis/buildGenesisBlock.test.ts
    testing/genesis/findGenesisBlock.requireValidators.test.ts
    testing/genesis/forkScheduleAbstain.test.ts
    testing/genesis/forkScheduleAgreement.test.ts
    testing/genesis/forkScheduleWatch.test.ts
    testing/genesis/genesisHashTool.test.ts
    testing/genesis/genesisMismatch.test.ts
    testing/genesis/genesisPin.test.ts
    testing/genesis/genesisSchedule.test.ts
    testing/genesis/identityCarryover.test.ts
    testing/genesis/normalizeGenesisForHash.test.ts
    testing/genesis/restoreSnapshot.hashAtRestore.test.ts
    testing/genesis/restoreSnapshot.manifestPin.test.ts
    testing/state-snapshot/verify-snapshot.test.ts
    src/features/staking/seatProofSlot.apply.test.ts
    src/features/staking/seatProofSlots.test.ts
    tests/staking/proofSubmit.test.ts
    tests/staking/seatAdmission.test.ts
    tests/staking/seatHolderChallenge.test.ts
    tests/staking/seedNft.test.ts
    tests/staking/solanaProof.test.ts
    tests/staking/solanaRpc.test.ts
    tests/staking/solanaTxReplyCap.test.ts
    tests/staking/stakeProofAgreement.test.ts
    tests/web2/proxy.test.ts
    tests/web2/dahrSessionCap.test.ts
    tests/web2/web2ProxyRequestLimits.test.ts
    src/libs/network/web2ProxyRequestRpc.test.ts
    src/libs/abstraction/telegramAttestation.test.ts
    src/libs/abstraction/web2/domainLookup.test.ts
    src/libs/abstraction/web2/githubToken.test.ts
    scripts/test-consensus.registration.test.ts
    # Apply determinism, identity admission and sudo auth (launch rows 3, 7, 8)
    src/features/incentive/pointsApplyPure.test.ts
    src/libs/blockchain/gcr/applyTime.test.ts
    src/libs/blockchain/gcr/gcr_routines/identityManager.xmBinding.test.ts
    src/libs/blockchain/gcr/gcr_routines/identityManager.xmNetwork.test.ts
    src/libs/blockchain/gcr/gcr_routines/routines/xmLinkNetworks.test.ts
    src/libs/blockchain/gcr/gcr_routines/noAccountRowsOutsideApply.test.ts
    src/libs/blockchain/gcr/gcr_routines/routines/scoreIdentityRoutines.test.ts
    src/libs/blockchain/gcr/gcr_routines/routines/zkAttestationContext.test.ts
    src/features/zk/merkle/currentStateSelect.test.ts
    src/features/zk/merkle/committedTreeReuse.test.ts
    src/features/zk/merkle/carriedCommitments.test.ts
    src/features/zk/proof/publicSignals.test.ts
    src/features/zk/proof/attestationAdmission.test.ts
    src/libs/blockchain/genesis/genesisSeedingTime.test.ts
    src/libs/identity/humanPassportClaimGate.test.ts
    src/libs/network/manageGCRRoutines.scoreGate.test.ts
    src/libs/identity/providers/scoreRefresh.test.ts
    src/libs/network/authReplayCache.test.ts
    src/libs/network/httpBodyBinding.test.ts
    src/libs/network/manageNodeCall.message.test.ts
    src/features/storageprogram/readAuth.test.ts
    src/libs/network/manageGCRRoutines.humanPassportClaim.test.ts
    src/libs/network/manageGCRRoutines.readOnly.test.ts
    src/libs/network/manageGCRRoutines.syncPush.test.ts
    src/libs/omniprotocol/protocol/noConsensusStateWrites.test.ts
    src/libs/l2ps/innerTxDecrypt.test.ts
    src/libs/l2ps/syncedRowRefusal.test.ts
    src/libs/l2ps/l2psSyncPaging.test.ts
    src/libs/network/handlers/l2psSyncAdversarial.test.ts
    src/libs/network/routines/transactions/handleL2PSChainId.test.ts
    src/libs/l2ps/l2psAggregatorSettlement.test.ts
    src/libs/l2ps/l2psAggregatorTeardown.test.ts
    src/libs/l2ps/l2psApplyTime.test.ts
    src/libs/l2ps/l2psSettlementOldPath.test.ts
    src/libs/l2ps/settlement/admission.test.ts
    src/libs/l2ps/settlement/aggregator.test.ts
    src/libs/l2ps/settlement/batchSeats.test.ts
    src/libs/l2ps/settlement/bootCheck.test.ts
    src/libs/l2ps/settlement/ed25519.test.ts
    src/libs/l2ps/settlement/encoding.test.ts
    src/libs/l2ps/settlement/planner.test.ts
    src/libs/l2ps/settlement/transfer.test.ts
    src/libs/l2ps/settlement/validation.test.ts
    src/libs/network/peerHttpAuth.test.ts
    src/libs/network/sudoReplayFloor.test.ts
    src/libs/network/tlsnotaryRoutesGate.test.ts
    scripts/sudo-call.test.ts
    testing/loadgen/src/features/gcr/gcr_identity_loadgen.test.ts
    testing/loadgen/src/features/gcr/gcr_points_smoke.test.ts
    # Loadgen error logging (#708), including the guard against silent catches
    testing/loadgen/src/features/omni/close_log.test.ts
    testing/loadgen/src/features/peersync/shared.test.ts
    testing/loadgen/src/features/peersync/snapshot_reply_log.test.ts
    testing/loadgen/src/features/tlsnotary/shared.test.ts
    testing/loadgen/src/framework/common.test.ts
    testing/loadgen/src/framework/rpc_json_log.test.ts
    testing/loadgen/src/framework/silent_catch.test.ts
    testing/loadgen/src/im_shared.test.ts
    testing/loadgen/src/rpc_ready_log.test.ts
    testing/loadgen/src/token_holders_export.test.ts
    testing/loadgen/src/token_names_from_runs.test.ts
    testing/loadgen/src/token_script_complex_policy_amounts.test.ts
    testing/loadgen/src/token_script_complex_policy_object_amounts.test.ts
    testing/loadgen/src/token_settle_check_balance_log.test.ts
    testing/loadgen/src/token_total_supply_log.test.ts
    # XM contract reads, XM results and XM/DemosWork request logs
    src/features/multichain/routines/errorKind.test.ts
    src/features/multichain/routines/executors/contract_read.test.ts
    src/features/multichain/routines/executors/contract_read.bounds.test.ts
    src/features/multichain/routines/executors/executorLogs.test.ts
    src/libs/network/routines/transactions/demosWork/handleDemosWorkRequest.test.ts
    src/features/multichain/routines/executors/unknownOutcome.test.ts
    src/features/multichain/xmImportPaths.test.ts
    src/features/multichain/xmLogging.test.ts
    src/features/multichain/xmOutcome.test.ts
    src/features/multichain/xmScriptShape.test.ts
    src/features/web2/validator.test.ts
    src/libs/blockchain/routines/validateTransaction.xmScript.test.ts
    src/libs/network/outboundAdmission.test.ts
    src/libs/network/outboundBeforeCalls.test.ts
    src/libs/network/outboundSwitches.confirm.test.ts
    src/libs/network/routines/transactions/demosWork/handleDemosWorkRequest.outcomes.test.ts
    src/libs/network/routines/transactions/web2AttestedResponse.test.ts
    src/utilities/checkSignedPayloads.test.ts
    src/features/zk/proof/verifyProofGate.test.ts
    src/libs/blockchain/gcr/gcr_routines/storageAclRules.test.ts
    src/libs/gossip/heightsUrlAnnounce.test.ts
    src/libs/gossip/recordsCanonicalKey.test.ts
    src/libs/gossip/txValidator.test.ts
    src/libs/l2ps/historyRequest.bounds.test.ts
    src/libs/l2ps/innerTxDecrypt.admission.test.ts
    src/libs/network/handlers/l2psAccountHistory.test.ts
    src/libs/network/handlers/storageReadGate.test.ts
    src/libs/network/rateLimiter.buckets.test.ts
    src/libs/network/routines/transactions/handleL2PSBacklog.test.ts
    src/libs/network/rpcBody.test.ts
    src/libs/omniprotocol/protocol/handlers/metaPeerText.test.ts
    src/libs/omniprotocol/transport/MessageFramer.smallRequests.test.ts
    src/features/storageprogram/restReadGate.test.ts
    src/features/zk/proof/groth16Outcome.test.ts
    src/libs/network/publicReadCap.test.ts
    src/libs/network/handlers/readRouteBounds.test.ts
    src/libs/network/routines/nodecalls/inFlightCap.test.ts
    src/libs/network/handlers/l2psHandlers.test.ts
    src/features/l2ps-messaging/tests/verificationBudget.test.ts
    src/features/l2ps-messaging/tests/historyVerifyLimit.test.ts
    src/features/l2ps-messaging/tests/relayLimits.test.ts
    src/features/l2ps-messaging/tests/forwardedClient.test.ts
    src/libs/blockchain/gcr/gcr_routines/udProviderLoops.test.ts
    src/libs/peer/helloBackBound.test.ts
    src/libs/peer/helloUrlTakeover.test.ts
)

list_suite_files() {
    find "${SUITE_DIRS[@]}" -name '*.test.ts'
    printf '%s\n' "${SUITE_FILES[@]}"
}

if [ "${1:-}" = "--list" ]; then
    list_suite_files | sort -u
    exit 0
fi

runner_for() {
    if grep -q 'from "bun:test"' "$1"; then
        echo bun
    elif grep -q 'jest\.' "$1"; then
        echo jest
    else
        echo bun
    fi
}

failed=()
count=0
while IFS= read -r file; do
    count=$((count + 1))
    echo "::group::$file ($(runner_for "$file"))"
    if [[ "$(runner_for "$file")" = jest ]]; then
        npx jest --maxWorkers=1 "$file" < /dev/null
    else
        bun test "./$file" < /dev/null
    fi
    status=$?
    echo "::endgroup::"
    if [ "$status" -ne 0 ]; then
        failed+=("$file")
        echo "::error file=$file::test file failed"
    fi
done < <(
    if [[ "$#" -gt 0 ]]; then
        printf '%s\n' "$@"
    else
        list_suite_files | sort -u
    fi
)

echo "consensus suites: $count files, ${#failed[@]} failed"
if [ "$count" -eq 0 ]; then
    echo "::error::no test files found under ${SUITE_DIRS[*]}"
    exit 1
fi
for file in "${failed[@]}"; do
    echo "  FAILED $file"
done
[ "${#failed[@]}" -eq 0 ]
