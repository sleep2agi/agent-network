import { externalWork } from "./federation-security.js";
import { clientDirectory, federatedSend, federatedSendHuman, startFederationMessaging } from "./federation-messaging.js";
import { createFederationRouter, directoryPath } from "./federation-routes.js";
import { createHash } from "node:crypto";
import { existsSync, statfsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { hostSupervisorIdentityRows } from "./host-supervisor-identity.js";
import { buildServeErrorResponse } from "./serve-error.js";
import { sanitizeRuntimeReadiness } from "./runtime-readiness.js";
import { sanitizeWindowsRuntimeBoundaryCapabilities } from "./windows-runtime-boundaries.js";
import { sanitizeAgyQuota, type AgyQuotaSnapshot } from "./agy-quota-sanitize.js";
import { sanitizeCodexQuotaForSnapshot, type CodexQuotaSnapshot } from "./codex-quota-sanitize.js";
import { sanitizeGrokQuotaForSnapshot, type GrokQuotaSnapshot } from "./grok-quota-sanitize.js";
import {
  deleteHubSubscriptionAccount,
  getSubscriptionAccountMeta,
  listHubSubscriptionAccounts,
  parseSubscriptionProvider,
  SUBSCRIPTION_PROVIDERS,
  type SubscriptionProvider,
} from "./hub-subscription-accounts.js";
import { handleStudioMesProxyRequest } from "./studio-mes-proxy.js";
import { evaluateStudioPermissionCheck } from "./studio-permission-check.js";
import { extractSanitizedContextUsage, type ContextUsageSnapshot } from "./opencode-usage-sanitize.js";
import { parallelSupervisorReady, projectParallelSessions } from "./parallel-sessions.js";
import { sanitizeWorktreeMetadata, type WorktreeMetadataProjection } from "./git-worktree-validate.js";
import { markGzipReusable, maybeGzipResponse, trimLightTask } from "./http-gzip";
import { ifNoneMatchHits, invalidateStatusReadCache, memoStatusBody } from "./status-read-cache";
import { dispatchQueueInfo, queueDepthByNode, queueDepthKey } from "./task-queue-ahead.js";
import { sessionTaskOnDispatch } from "./session-task-on-dispatch.js";
import { AGENT_TEAM_SCOPE_DENIED, clearNodeFromAgentTeams, createAgentTeam, deleteAgentTeam, listAgentTeams, ownedScope, setNodeAgentTeam, updateAgentTeam } from "./agent-teams.js";
import { TASK_CONTENT_MAX, sessionTaskPreview } from "./shared/task-content-limit.js";
import { statusAliasResolverRead } from "./status-alias-resolver.js";
import { readNodeHealth } from "./node-health-store.js";
import { wantsAllTools } from "./tool-audience.js";
import { assertNodeHealthy, degradedLayers } from "./node-health-guard.js";
import { deleteNodeGrants, GRANT_CAPABILITIES, grantsWithinManaged, listNodeGrants, parseNodeGrants, replaceNodeGrants } from "./node-grants.js";
import { adoptOrphanChildrenOfDeletedNode, auditDelegatedLifecycle, listNodeLifecycleAudit, resolveLifecycleCaller } from "./node-lifecycle-grants.js";
import { listChildTokenInheritedUsage, observeLegacyChildInheritedUsage } from "./child-token-shadow-audit.js";
import { canManageNodeSkills, createSkillHttp, enqueueNodeSkillInstall, enqueueNodeSkillUninstall, findSkillNetwork, getNodeSkillRequestStatus, getSkillDetailHttp, listSkillHubAudit, listSkillsHttp, listTeamSkillsForNetwork, patchSkillHttp, resolveNodeSkillTarget, reviewSkillCore } from "./skillhub.js";
import { readReportedWorkdir, workdirProjection } from "./node-workdir.js";
import { createSessionRequest, findFreshResult, findOpenRequest, getSessionRequest, ensureSessionRequestsTable } from "./opencode-session-requests.js";
import { userManageScope, canUserManageNode, USER_GRANT_CAPABILITIES, USER_GRANT_LEVELS, USER_GRANT_SCOPES, canGrantUserScope, listUserGrants, setUserGrant } from "./user-grants.js";
import { isInboxTightening, isPermissionModeTightening } from "./permission-tightening.js";
import { permissionManagementAudit, permissionManagementDenial } from "./node-permission-management.js";
import { auditDepartment, createDepartment, deleteDepartment, listDepartments, setAgentDepartment, setMemberDepartment, updateDepartment } from "./departments.js";
import { getOrgGoal, listOrgGoals, orgGoalHistory, putOrgGoal } from "./org-goals.js";
import { clearNodeFromCommandConfig, getNetworkCommanderConfig, putNetworkCommanderConfig } from "./command-config.js";
import { handleCommandEntry } from "./command-entry.js";
import { createTunnelClientManager, isLoopbackTunnelControlRequest } from "./tunnel-client.js";
import { getMemberGoal, listMemberGoals, putMemberGoal } from "./member-goals.js";
import { activeBinding, createdDaemon } from "./node-daemon-bindings.js";
import { countInFlightTasks } from "./node-in-flight-tasks.js";
import { addManualMember, canManageGroup, createDepartmentGroup, getDepartmentGroup, groupById, groupTx, groupViewerCan, isGroupMember, listGroupMembers, listVisibleGroups, readGroup, removeManualMember, renameGroup, syncDepartmentGroups } from "./department-groups.js";
import { DEPARTMENT_SCOPE_DENIED, departmentLeaders, departmentSubtree, headScope, listDepartmentProjectGrants, managedDepartmentIds, membersIn, replaceDepartmentProjectGrants } from "./department-heads.js";
import { redactMessageRow } from "./redact-tokens.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { reportedOsUser } from "./os-user.js";
import { parseDbTimestampMs } from "./db-timestamp.js";
import { buildControllableMap, isLifecycleControllable } from "./node-lifecycle-controllable.js";
import { resolvePort } from "./resolve-port.js";
import { normalizeSessionRuntime } from "./runtime-label.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod/v4";
import { registerTools } from "./tools.js";
import { db, logTaskEvent, logAudit, syncScheduledRunForTask, runDeferredBootBackfills, secretGrantsSchemaHealth, vaultSchemaHealth } from "./db.js";
import { ensureNetworkRulesOnce, readNetworkRules, writeNetworkRules } from "./network-rules.js";
import { deriveTeamRulesView } from "./team-rules-status.js";
import { recentNodeIdentityConflicts } from "./node-identity-conflict.js";
import { DAEMON_RECONNECT_GRACE_MS, daemonUnreachable } from "./daemon-reachability.js";
import { createSSEStream, createNetworkObserverStream, createUserEventStream, pushEvent, pushNetworkObserverEvent, getSSEStats, PRINTABLE_OBSERVER_KEY_PREFIX, closeUserStreamsInNetwork, getUserPresence, onUserPresenceChange, pushUserEventToNetwork, taskStreamTimes, taskStreamVersion, tryReserveNetworkSseSlot } from "./push.js";
import { checkAndConsumeStorageQuota, checkNetworkNotFrozen, checkStorageQuotaPreview, consumeDailyTaskQuotaInTx, ensureTenantQuotaSchema, getNetworkCloudQuotaSummary, getTierQuotaLimits, isTenantQuotasEnabled, publicQuotaErrorBody, refundStorageQuota, releaseStorageReservation, reserveStorageQuota, resolveNetworkTier, settleStorageReservation, utcDayKey } from "./tenant-quotas.js";
import { cloudTenantRateMonitor, handleAdminCloudRequest, recordTenantQuotaDenial, resolveLegacySseNetworkId, TenantQuotaError } from "./tenant-rest.js";
import { adminAuth, registrationMode } from "./admin-auth-settings.js";
import { createExternalAuthRouter, ensureAuthIdentitiesSchema, type ExternalAuthRouterDeps } from "./auth-external-routes.js";
import { enterMcpInflight, leaveMcpInflight, getMcpInflightStats } from "./mcp-inflight.js";
import { eventLoopStats, startEventLoopLagMonitor } from "./event-loop-lag.js";
import { aliasBaselineRefreshState, refreshAliasBaseline } from "./alias-baseline.js";
import { broadcastRecentState, enqueueBroadcast } from "./broadcast-fanout.js";
import { assertNodeActive } from "./lifecycle-guard.js";
import { pushInboxEvent } from "./inbox-count.js";
import { resolveInboxCaller, inboxPrincipalFilter } from "./inbox-caller.js";
import { inboxAtIsoUtc, inboxScope, inboxCrossNetworkRejected, inboxNetworkFilter } from "./inbox-endpoint-helpers.js";
import { canListOpencodeSessions } from "./opencode-session-access.js";
import { runtimeIsOpencode } from "./opencode-runtime.js";
import { isHumanToken } from "./human-token.js";
import { handleVoiceModels, speechStatus, voiceModelsPath } from "./voice-models.js";
import { getVoiceRealtimeConfig, handleVoiceRealtime, voiceRealtimePath, type RealtimeStreamPost } from "./voice-realtime.js";
import {
  createModelVisibilityResolver,
  createSseModelRedactor,
  getUserPreferences,
  getUserShowModelInfo,
  hasHiddenModelUsers,
  redactSnapshotModelFields,
  setUserPreferences,
  userPreferencesVersion,
  type ModelVisibilityCaller,
} from "./user-preferences.js";
function resolveCallerNodeId(tokenId: string | null | undefined): string | null {
  if (!tokenId) return null;
  const r = resolveNodeCaller(tokenId);
  return r.ok && r.kind === "node" ? r.nodeId : null;
}

function modelVisibilityCallerFromAuth(auth: { userId: string; networkId: string | null; tokenId?: string | null } | null): ModelVisibilityCaller {
  if (!auth) return { humanUserId: null, callerNodeId: null };
  if (auth.networkId) return { humanUserId: null, callerNodeId: resolveCallerNodeId(auth.tokenId) };
  return { humanUserId: isHumanToken(auth.tokenId) ? auth.userId : null, callerNodeId: null };
}

import { decisionHandshake, decisionPluginPath, handleDecisions } from "./decision-plugin/index.js";
import { getMachineAlias, setMachineAlias, normalizeMachineAlias, countNodesOnHost, MACHINE_ALIAS_MAX } from "./machine-alias.js";
import { pendingSecretRequests, clearSecretRequest } from "./secret-request-ui.js";
import { createSecretGrants, createSecretGrantsBatch, deleteNetworkSecretWithGrants, extractSecretBrokerCapability, grantCountsByVaultKey, leaseBrokerSecretsForNode, listSecretAuditLogs, listSecretGrants, revokeSecretGrant, sweepExpiredSecretGrants, updateSecretDeliveryMode, updateSecretGroup, updateSecretMeta, vaultGrantUnsupportedReason, verifyAckBrokerGrantsForNode, type SecretBrokerCapability } from "./secret-grants.js";
import { sweepUnconfirmed } from "./acked-unconfirmed.js";
import { notifyExpiredTasks, type ExpiredTaskRow } from "./task-expiry-notice.js";
import { expireStaleOpenTasks } from "./task-stale-open.js";
import { expireDeliveredToOfflineTargets } from "./task-offline-delivery.js";
import { patrolPendingTaskExpiry } from "./task-queue-expiry.js";
import { flagOrphanTasks } from "./task-orphan.js";
import { addAgentNetworkScope, addHumanNetworkScope, addNetworkScope, addOwnTrafficScope, addAgentTimelineScope as agentTimelineScope, canRestWriteNetwork, canRestWriteNetworkAsHuman, canRestWriteNodeSecurity, getUserNetworkIds, resolveRestNetworkScope, resolveRestWriteNetworkId, singleNetworkId, type RestNetworkScope } from "./network-scope.js";
import { attachReplyUsageReferences, countPendingInboxMessages, queryRecentInboxMessages } from "./inbox-messages-query.js";
import { withBusyElapsed } from "./scheduled-failure-code.js";
import { pickAliasNetwork } from "./rest-alias-network-fallback.js";
import { lifecycleProjections, lifecycleRequestResponse } from "./node-lifecycle-read.js";
import { executionProjection } from "./task-execution-summary.js";
import { parseOrgLiveFlowQuery, queryOrgLiveFlow } from "./org-live-flow.js";
import { withTaskAttachmentSummary } from "./task-attachment-summary.js";
import { queryNeedsYou, validateNeedsYouQuery } from "./needs-you.js";
import {
  clampProfileCardWaitMs,
  getNodeProfileCard,
  PERFORMANCE_MAX_BODY_BYTES,
  PROFILE_CARD_LIVE_WAIT_DEFAULT_MS,
  putNodePerformance,
} from "./profile-card.js";
import {
  clampCodexLoginWaitMs,
  CODEX_LOGIN_MAX_BODY_BYTES,
  CODEX_LOGIN_POLL_DEFAULT_WAIT_MS,
  CODEX_LOGIN_START_DEFAULT_WAIT_MS,
  enqueueCodexLoginRequest,
  readCodexLoginRequest,
  sanitizeCodexLoginProjection,
  type CodexLoginState,
} from "./codex-login.js";
import { projectCodexCatalog, sanitizeCodexModelSource, type CodexModelSourceSnapshot } from "./codex-catalog.js";
import { handleNodeCallQueue } from "./call-queue.js";
import {
  clampGrokLoginWaitMs,
  enqueueGrokLoginRequest,
  GROK_LOGIN_MAX_BODY_BYTES,
  GROK_LOGIN_POLL_DEFAULT_WAIT_MS,
  GROK_LOGIN_START_DEFAULT_WAIT_MS,
  readGrokLoginRequest,
  sanitizeGrokLoginProjection,
  type GrokLoginState,
} from "./grok-login.js";
import { isGrokAcpRuntime } from "./config-apply-validate.js";
import { projectGrokCatalog } from "./grok-catalog.js";
import {
  clampRuntimeInstallWaitMs,
  enqueueRuntimeInstallPost,
  prepareRuntimeInstallPoll,
  readRuntimeInstallDoorbell,
  RUNTIME_INSTALL_MAX_BODY_BYTES,
  RUNTIME_INSTALL_POLL_DEFAULT_WAIT_MS,
  RUNTIME_INSTALL_RECHECK_DEFAULT_WAIT_MS,
  RUNTIME_INSTALL_START_DEFAULT_WAIT_MS,
  sanitizeRuntimeInstallCapability,
} from "./runtime-install.js";
import { listAdoptionCandidates, snapshotReportsAdoptionDiscovery } from "./adoption-candidates.js";
import { restrictedMemberSeesFile, restrictedMemberAttachmentsDenied } from "./restricted-files.js";
import { dmParticipantSeesFile, listDmThread, listDmThreads, sendHumanDm } from "./human-dm.js";
import { groupMemberSeesFile, groupUnreadFor, listGroupMessages, listGroupThreads, markGroupRead, memberGroup, sendGroupMessage } from "./group-messages.js";
import { getTaskAccessMode, isTaskScoped, listProjectGrants, replaceTaskGrants, newMemberTaskAccess } from "./task-access.js";
import { canMessageAgent, isAgentRestricted, visibleAgents, listAgentGrants, listGroupGrants, getAgentAccessMode, replaceAgentGrants, restrictedNetworkIds, usernameIsAgentAlias, listAgentGroups, createAgentGroup, updateAgentGroup, replaceAgentGroupMembers, deleteAgentGroup, usersGrantedGroup, listDepartmentGrants, departmentCoverage } from "./agent-access.js";
import { broadcastVerdict, dispatchVerdict, filterBroadcastByInbox, humanOnlyVerdict, inboxDenied, inboxSenderFromAuth, NODE_PERMISSION_MODES, nodeDecide, nodeIdentity, nodePermissionDeniedBody, nodePermissionsFlag, streamVerdict, writeVerdict, type InboxSender, type NodeIdentity, type NodePermissionMode, type Verdict } from "./node-permissions.js";
import { validateAvatarUrl } from "./avatar-validate.js";
import { narrowTags, parseStoredTags, validateDescription, validateScalarAttr } from "./node-attrs-validate.js";
import { daemonDefaultWorkdirRoot } from "./create-node-validate.js";
import { scopedProfileName, setMemberDisplayName, validateHumanDisplayName } from "./member-display-name.js";
import { register, login, resolveToken, tokenRejection, tokenRejectionWithId, isExpiredSessionToken, sessionIdleDays, listSessions, revokeSession, revokeOtherSessions, getUserNetworks, getUserAllNetworks, createNetwork, deleteNetwork, adminDeleteEmptyNetwork, renameNetwork, changePassword, issueUserToken, getUserTokenMeta, listTokens, createToken, revokeToken, getNetworkMembers, getNetworkHumans, getUserNetworkRole, getEffectiveNetworkRole, addNetworkMember, adminCreateUser, listUsersWithMemberships, updateMemberRole, removeNetworkMember, createInvite, joinByInvite, createNetworkTokenForNode, type AuthUser } from "./auth.js";
import { abortRename, cleanupCommittedRenameSessions, commitRename, prepareRename, resolveCanonicalAlias } from "./rename.js";
import { sharedSendDedup, buildDuplicateSendPayload } from "./send_dedup.js";
import { clientRequestIdFromMeta, idempotentTaskId, idempotentTaskMatches, type StoredIdempotentTask } from "./task-idempotency.js";
import { getLoginClientIp, normalizePeerIp, sharedLoginFailureLockout, sharedLoginIpRateLimiter } from "./auth_login_guard.js";
import { isLightNodeList } from "./node-list-query.js";
import {
  FILE_ID_REGEX,
  MAX_REMOTE_UPLOAD_BYTES,
  MAX_REQUEST_CONTENT_LENGTH,
  MAX_UPLOAD_BYTES,
  PRESIGN_RATE_MAX_PER_WINDOW,
  UPLOAD_RATE_MAX_PER_WINDOW,
  buildStoragePath,
  pathForExistingBlob,
  isValidCalendarBucket,
  generateFileId,
  getDateBucket,
  getUploadsRoot,
  indexEntryPath,
  isPathInsideUploadsRoot,
  sanitizeExt,
  sharedPresignRateLimiter,
  sharedUploadRateLimiter,
  stripHostLocalPathsForCrossHostSafe,
  validateAttachments,
  validateIndexEntry,
  DM_FILE_SCOPE,
} from "./uploads.js";
import { mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, statSync, unlinkSync, renameSync } from "fs";
import { dirname as pathDirname, join as pathJoin } from "path";
import { startRetentionSweeper } from "./retention.js";
import { sweepEmptyNodeRows } from "./empty-node-sweeper.js";
import { sweepStalePendingUploads } from "./pending-upload-sweeper.js";
import { versionStats } from "./version-stats.js";
import { startStaleSessionSweeper } from "./stale-sweeper.js";
import { scanNodeFailureAlerts, scanModelAuthBlockedNodes } from "./node-failure-alert.js";
import { scanStarvedSchedules } from "./schedule-starved.js";
import { scanNodeBusyCircuit } from "./node-serviceability.js";
import {
  AUDIT_LOG_REST_SELECT,
  COMPLETION_REST_SELECT,
  NETWORK_REST_SELECT,
  SESSION_REST_SELECT,
  TASK_EVENT_REST_SELECT,
  TASK_REST_SELECT,
} from "./rest-projections.js";
import { resolveRestFromSession } from "./rest-identity.js";
import { resolveNodeCaller } from "./create-node.js";
import { stampTaskAuthOrigin, type TaskAuthOrigin } from "./task-auth-origin.js";
import { diagnoseTask } from "./task-diagnostic.js";
import { listTaskLateReplies } from "./task-late-replies.js";
import { buildTaskTree, findVisibleParentTask } from "./task-tree.js";
import { isRootHumanOriginator, recallTaskTree } from "./task-tree-control.js";
import { recallTaskRecord } from "./task-recall.js";
import { attachTaskQueues, cancelWaiting, reportTaskQueue, retireUnclaimedQueues } from "./task-queue-receipt.js";
import { bumpTaskToFront, nextFrontRankForTarget } from "./task-queue-front.js";
import { pushTaskStageEvent } from "./task-stage-push.js";
import { prepareReplacement, takeReplacement, type QueueReplacement, type QueueSource } from "./task-queue-replace.js";
import { evictTaskStageMemory, overlayTaskStageFromMemory, reportTaskStageMemory } from "./task-stage-memory.js";
import { readRulesFileResult, RULES_REQUEST_STALE_MS } from "./rules-file-result.js";
import { clampRulesFileWaitMs, waitForRulesFileResult } from "./rules-file-waiter.js";
import {
  OPENCODE_V2_PROVIDER_ACK_MAX_BODY_BYTES,
  OPENCODE_V2_PROVIDER_CLIENT_MAX_BODY_BYTES,
  OPENCODE_V2_PROVIDER_WAIT_DEFAULT_MS,
  ackOpenCodeV2ProviderRequest,
  clampOpenCodeV2ProviderWaitMs,
  createOpenCodeV2ProviderRequest,
  pullOpenCodeV2ProviderRequest,
  readOpenCodeV2ProviderRequest,
  startOpenCodeV2ProviderSweepTimer,
  waitForOpenCodeV2ProviderResult,
} from "./opencode-v2-provider-relay.js";
import { assertScheduledTaskBackendSupported, handleScheduledTaskRequest, startScheduledTaskScheduler } from "./scheduled-tasks.js";
import { startDueReminderTimer } from "./requirement-due-reminders.js";
import { clearNodeFromRequirements, conditionalJson, handleRequirementsRequest } from "./requirements.js";
import {
  readHubProviders,
  putHubProvider,
  testHubProvider,
  generateGuide,
  testProviderFromDaemon,
  PROVIDER_WRITE_STATUS,
  readHubProviderBindings,
  syncHubProvider,
  providerWriteStatus,
} from "./hub-provider-config.js";
import { PROVIDER_REACHABILITY } from "./provider-reachability.js";
import {
  deleteNetworkVoiceConfig,
  readNetworkVoiceConfig,
  readNetworkVoiceCredentials,
  saveNetworkVoiceConfig,
  voiceWriteStatus,
} from "./voice-asr.js";
import {
  StorageSsrfError,
  completeStorageUpload,
  createUploadRelayTicketStore,
  deleteExternalStorageObject,
  deleteNetworkStorageConfig,
  isAwsEc2Hostname,
  isStorageLoopbackAllowed,
  parseStorageCallerCloud,
  parseStorageRoutePreference,
  presignStorageUpload,
  readActiveNetworkStorageConfig,
  readNetworkStorageConfig,
  resolveStorageDownload,
  safeStorageFetch,
  saveNetworkStorageConfig,
  storageWriteStatus,
  testNetworkStorageConfig,
  validateStorageConfigUrlsAsync,
  verifyStorageConfigPrivateAsync,
  type StorageRouteOptions,
} from "./storage-relay.js";
import { readLastConfigUpdate } from "./node-config-last-update.js";
// #4495 —— 源目录 / 新建节点 / 复用已有 Session 的能力值。Hub 只认这几个**精确**字符串,
// 别的值一律不投影(daemon 上报的是自由 JSON,不能把任意串透给客户端当能力)。
import { SOURCE_DIRECTORY_CAPABILITY } from "./contracts/session-source-directory.js";
import { SOURCE_FORK_CAPABILITY } from "./contracts/session-source-transport.js";
import { SOURCE_DELIVERY_CAPABILITY } from "./contracts/session-source-delivery.js";
import { PROJECT_CREATE_CAPABILITY, SESSION_ATTACH_CAPABILITY } from "./contracts/session-project-create.js";
import {
  readTokenUsage,
  readTokenUsageByDepartment,
  readTokenUsageByModel,
  readTokenUsageDailySeries,
  readTokenUsageHourly24h,
  reportTokenUsage,
  sumTokenUsage,
  tokenUsageCoverage,
  type TokenUsageReadOpts,
} from "./node-token-usage.js";
import {
  readNetworkTurnCosts,
  readSubscriptionMonth,
  readSessionTurnTokenUsage,
  readTaskTurnTokenUsage,
  reportTurnTokenUsage,
} from "./turn-token-usage.js";
import { handleTurnPriceRule } from "./turn-price-rules.js";
import { readBuildInfo } from "./build-info.js";
import { requestProviderApplication } from "./daemon-provider-snapshots.js";
import { authorizeNodeSecretAccess, requestNodeSecrets, getScopedSecrets } from "./scoped-secrets.js";
import {
  createUserSecretGrant,
  deleteUserSecret,
  getUserSecretPlaintext,
  isNodePrivateToOwner,
  listUserSecretGrants,
  listUserSecrets,
  revokeActiveUserSecretGrantsForNode,
  revokeActiveUserSecretGrantsForUserInNetwork,
  revokeActiveUserSecretGrantsForUserNode,
  revokeUserSecretGrantByOwner,
  upsertUserSecret,
} from "./user-secrets.js";
import { validScopedSecretKey } from "./shared/scoped-secret-contract.js";
import { VaultError } from "./vault.js";
import { readEnvTransportLog } from "./env-transport-gate.js";
import { enforceImpactOf, normalizePeerAllowlist, normalizeToolAllowlist, restAllowlistVerdict, restRouteLabel } from "./node-permissions.js";
import { labelRoute, mcpRouteLabel, recordRouteTiming, routeStats, setRouteCallerMasterToken, setRouteCallerTokenReader, takeTickRouteCosts, timedJob } from "./route-timing.js";
import { resetRequestMemo, setRequestClientIP } from "./request-memo.js";
import { handleExternalScheduleEditRequest } from "./external-schedule-edits.js";
import { createVoiceControlRelay } from "./voice-control.js";
import { createNodeSessionControlRelay } from "./node-session-control.js";
import { createSessionSourceTransport } from "./session-source-transport.js";
import { recordDeliveredStaleEvents } from "./task-lifecycle-watcher.js";
import { SIDE_THREAD_FEATURE_FLAG, SideThreadCoordinator, SideThreadPortRegistry, SideThreadStore, type SideThreadActor, type SideThreadAttachmentRef, type SideThreadExecutionPort } from "./side-thread.js";
import { handleSideThreadHttpRequest } from "./side-thread-http.js";
import { handlePlanRestRequest } from "./plan-rest.js";
import { handlePlanGatewayRequest } from "./plan-gateway.js";
import { handleHubExportImportRequest, MAX_HUB_BUNDLE_BYTES } from "./hub-export-import.js";
import { getHubCapabilities, isCloudMode, normalizeCloudRegisterFailure, resolveDefaultNetworkId, sharedCloudRegisterRateLimiter, verifyCloudTurnstile } from "./cloud-onboarding.js";
import { releaseExpiredHolds } from "./plan-ledger.js";
import { isPlanEnabled } from "./plan-schema.js";
import { createProductionSideThreadTransport } from "./side-thread-production.js";
import { parseHubTimestamp } from "./hub-timestamp";
import { logTaskRejection } from "./task-rejection-log.js";
import { logAuthRejection } from "./mcp-rejection-log.js";
import { taskRejectionCounters } from "./rejection-counters.js";
import { neverConsumedExpiryCounters, noteNeverConsumedExpiry, neverConsumeGate, persistentNeverConsumedExpiries } from "./expiry-counters.js";
import { parentInferCounters } from "./parent-infer.js";
import { authAbuseSnapshot, noteLoginIpRateLimited, noteLoginLocked, noteRegisterRateLimited } from "./auth-abuse-counters.js";
import { legacyLicenseField, licenseStateOf } from "./license-state.js";
import { AVATAR_FIELD, avatarUrl, inspectAvatarImage, isMultipart, isValidAvatarVersion, MAX_AVATAR_BYTES, MAX_AVATAR_STORAGE_BYTES } from "./user-avatar-image.js";

const PORT = resolvePort(process.env.PORT);
const HOST = process.env.HOST || "127.0.0.1";
const AUTH_TOKEN = process.env.COMMHUB_AUTH_TOKEN;
setRouteCallerMasterToken(AUTH_TOKEN);
setRouteCallerTokenReader(req => requestToken(req)); // 函数声明会提升;与鉴权同一个取令牌优先级
const DEV_OPEN = process.argv.includes("--dev-open") || process.env.COMMHUB_DEV_OPEN === "1";
const TMUX_ENABLED = process.env.COMMHUB_ENABLE_TMUX === "1";
const SECURITY_LABEL = DEV_OPEN ? "⚠️ DEV OPEN MODE" : "🔒 secured";
const TMUX_ALLOWLIST = new Set(
  (process.env.COMMHUB_TMUX_ALLOWLIST || "")
    .split(",")
    .map((s) => normalizeRequestIp(s))
    .filter(Boolean)
);
let masterTokenDeprecationLogged = false;

// #175 PR2 starts fail-closed. Only a verified native adapter can be installed;
// the execution port deliberately has no ordinary task/FIFO delivery method.
export const sideThreadPortRegistry = new SideThreadPortRegistry();
export function installSideThreadExecutionPort(port: SideThreadExecutionPort): () => void {
  return sideThreadPortRegistry.install(port);
}
const sideThreadCoordinator = new SideThreadCoordinator(new SideThreadStore(db), sideThreadPortRegistry, {
  enabled: process.env[SIDE_THREAD_FEATURE_FLAG] === "1",
  authorizeNode: (actor, networkId, nodeId) => authorizeSideThreadNode(actor, networkId, nodeId),
  authorizeAttachment: (actor, networkId, ref) => authorizeSideThreadAttachment(actor, networkId, ref),
});
const productionSideThreadTransport = process.env[SIDE_THREAD_FEATURE_FLAG] === "1"
  ? createProductionSideThreadTransport(db)
  : null;
if (productionSideThreadTransport) installSideThreadExecutionPort(productionSideThreadTransport.port);

if (AUTH_TOKEN) {
  console.warn("[commhub] COMMHUB_AUTH_TOKEN is deprecated and will be removed in v1.0. See RFC-001.");
}

// POST /mcp bodies up to this size are parsed once up front to label the route (see the /mcp handler).
const MCP_LABEL_MAX_BYTES = 1024 * 1024;

// Read version from package.json so banners and /health stay in sync.
// ANET_EMBEDDED_COMMHUB_VERSION is set only by the standalone anet binary
// (bin/anet-bin.ts). npm/bunx leaves it unset and keeps the disk read.
/**
 * 2026-10-31 —— **有覆盖、零仲裁**（外部复核 (d)：
 * 「`versionSource`/`versionEnvIgnored` 在本仓库 0 命中 ⇒ `version` 是『有覆盖、零仲裁』的缺陷形态」）。
 *
 * 这个值有两个可能来源（standalone 二进制注入的 env / 磁盘 package.json），
 * 而 `/health` 只报结果、不报**谁赢了**。后果：
 *   · 有人改了 package.json 却发现线上版本没变（被 env 覆盖）
 *   · 或以为在用二进制内嵌版本，其实是磁盘那个
 * 两个方向都只能靠猜。⇒ 现在把来源作为字段一起给出。
 */
// 2026-10-31 —— 外部复核：「diagnosticIdValid 失败时**静默丢键** ⇒ id_absent 与 id_malformed
// 不可区分。」同一形状在本字段上：原来 unknown 同时表示「读失败」与「读到空」，
// 而两者的下一步完全不同（查文件权限 vs 修 package.json）。
// ⇒ 拆成两个值，不新增字段：**两个成因就不是一个取值**。
export type VersionSource = "embedded_env" | "package_json" | "read_failed" | "empty_value";
export function resolveServerVersion(
  embeddedRaw: string | undefined,
  readPackageVersion: () => string,
): { version: string; source: VersionSource } {
  const embedded = (embeddedRaw ?? "").trim();
  if (/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(embedded)) {
    return { version: embedded, source: "embedded_env" };
  }
  try {
    const v = readPackageVersion();
    if (v && v !== "?") return { version: v, source: "package_json" };
    return { version: "?", source: "empty_value" };
  } catch {
    return { version: "?", source: "read_failed" };
  }
}
const RESOLVED_VERSION = resolveServerVersion(process.env.ANET_EMBEDDED_COMMHUB_VERSION, () => {
  const url = new URL("../package.json", import.meta.url);
  return JSON.parse(require("fs").readFileSync(url, "utf8")).version || "?";
});
const SERVER_VERSION = RESOLVED_VERSION.version;
const SERVER_VERSION_SOURCE = RESOLVED_VERSION.source;

// Feature flags advertised on /health (see the /health handler). Exported for tests.
// node_permission_mode(#489):节点有 permission_mode、GET /api/nodes 每行带 viewer_can.permission_mode,
// PUT /api/nodes/:id/permission-mode 与 GET /api/networks/:id/node-permission-report 可用(RFC-041 第一阶段)。
// chat_groups(RFC-042,#457):部门群可用 —— …/departments/:dept/group、…/chat-groups(资料 / 成员 / 消息 / 已读)、
// GET /api/dm/threads 的 group_threads;群对象带 viewer_can {manage, post},会话行带 last_message 预览,成员带 username / display_name。
// node_inbox_allowlist:收件白名单可用 —— PUT /api/nodes/:id/inbox-allowlist { senders },GET /api/nodes 每行带 inbox_allowlist,
// 被挡的派活回 reason=sender_not_allowed,广播回 inbox_skipped(有人被跳过时才出现,没人被跳过时回执与以前逐字节相同)。
// scheduled_task_purge:POST /api/scheduled-tasks/:id/purge 真删一条已停下(cancelled / completed)的计划,连执行记录一起删;
// 还在跑的回 409 schedule_not_stopped(先 cancel)。
// node_inbox_allowlist_dept:收件白名单认 dept:<department_id>(该部门及子部门里的节点和人)。
// node_grants:节点管理授权 GET/PUT /api/nodes/:id/grants(能力 schedules × 范围 network/department/node × read/edit)。
// node_lifecycle_grants(#5975):节点独立授权创建、启停与删除节点（node_lifecycle / node_delete 独立开关 + 血缘展示 + 审计接口 GET /api/nodes/:id/lifecycle-audit）。
// skillhub_control(#5990):SkillHub HTTP 全读写/审核 + 按节点安装/卸载门铃 + GET /api/network/team-skills 全网同步。
// task_sender_is_node_owner(#6012):Hub 剥离客户端伪造的 meta.sender_is_node_owner 并权威落布尔值(含无主节点显式 false),节点据此判定可信本机直读。
// node_owner_assign(#7046):支持网络 owner/admin 通过 PUT /api/nodes/:id/owner 将节点人类负责人指派给同网非只读成员（含普通成员 member）或清空为 null。
// user_secrets_v1(#7053):个人密钥库（user_secrets + AES-256-GCM AAD 隔离）与仅本人私有节点授权 + 三处自动吊销护栏。
export const HUB_HEALTH_CAPABILITIES = ["status_node_id", "node_permission_mode", "chat_groups", "node_inbox_allowlist", "scheduled_task_purge", "node_inbox_allowlist_dept", "node_grants", "node_lifecycle_grants", "create_node_department", "storage_relay", "skillhub_control", "task_sender_is_node_owner", "node_owner_assign", "user_secrets_v1", "federation_directory", "federation_human_chat"] as const;

// In-memory log ring buffer — last N lines streamed via /api/server-logs.
// Wraps console.log/info/warn/error so EVERY existing log call lands here
// without source changes. Dashboard tails this buffer for "hub server log
// view" feature.
const LOG_RING_CAP = Number(process.env.COMMHUB_LOG_RING || 500);
type LogEntry = { ts: string; level: "log" | "info" | "warn" | "error"; line: string };
const logRing: LogEntry[] = [];
const _origConsole = { log: console.log.bind(console), info: console.info.bind(console), warn: console.warn.bind(console), error: console.error.bind(console) };
function pushLog(level: LogEntry["level"], args: any[]) {
  const line = args.map(a => typeof a === "string" ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })()).join(" ");
  logRing.push({ ts: new Date().toISOString(), level, line: line.slice(0, 4000) });
  if (logRing.length > LOG_RING_CAP) logRing.splice(0, logRing.length - LOG_RING_CAP);
}
console.log = (...args: any[]) => { pushLog("log", args); _origConsole.log(...args); };
console.info = (...args: any[]) => { pushLog("info", args); _origConsole.info(...args); };
console.warn = (...args: any[]) => { pushLog("warn", args); _origConsole.warn(...args); };
console.error = (...args: any[]) => { pushLog("error", args); _origConsole.error(...args); };

function normalizeMetaJson(meta: unknown): string | null {
  if (!meta || typeof meta !== "object") return null;
  // #222 cross-host safety — same sanitization as tools.ts so REST
  // /api/task and MCP send_task produce identical meta_json shapes.
  // Conditional: only strips `path` when `file_id` is also present
  // (preserves single-host feishu fallback per team rule — assume-unit-before-threshold: cap is in bytes
  // discipline of not breaking other call sites).
  try { return JSON.stringify(stripHostLocalPathsForCrossHostSafe(meta)); } catch { return null; }
}

// ── Rate limiter (in-memory, per IP) ──
const rateLimits = new Map<string, { count: number; resetAt: number }>();
function checkRateLimit(ip: string, maxPerMinute = 60): boolean {
  // Skip rate limiting for localhost/internal/unknown (dev/test)
  if (!ip || ip === "unknown" || ip === "127.0.0.1" || ip === "::1") return true;
  const now = Date.now();
  const entry = rateLimits.get(ip);
  if (!entry || now > entry.resetAt) {
    rateLimits.set(ip, { count: 1, resetAt: now + 60000 });
    return true;
  }
  if (entry.count >= maxPerMinute) return false;
  entry.count++;
  return true;
}
// Cleanup stale entries every 5 minutes. Interval is registered in
// startHub() (#476) — module scope must stay timer-free so importing
// this module neither holds the event loop open nor does periodic work.
function sweepStaleRateLimits(): void {
  const now = Date.now();
  for (const [ip, entry] of rateLimits) {
    if (now > entry.resetAt) rateLimits.delete(ip);
  }
}

// ── Factory: 每个请求创建新的 McpServer（stateless 模式）──
//
// 2026-11-23 —— 生产卡顿归因：`createServer()` 每条 /mcp 请求都要新建一次 McpServer，
// 把 105 个工具（含 zod → JSON Schema 转换）重新注册一遍。本地 455 会话库实测：
// 只发 JSON-RPC `ping`（完全不跑任何工具）也要 ~30 ms CPU/请求，而普通 REST
// （/api/session-requests、/health）只有 1–1.3 ms。线上 ≈28 req/s 的 /mcp 洪峰下，
// 光这一项就 ≈840 ms/s，正好对上「主线程吃满一个核 + 每 3–5 秒停顿一次」。
// ⇒ 按调用方上下文缓存**已注册好工具的 McpServer**，复用时只 connect/handleRequest/close。
//   缓存键由 createServer 的**同一个入参对象**生成（见 CREATE_SERVER_FIELDS），池子有上限，
//   拿不到就现建，所以行为与「每次新建」一致，只是跳过重复注册。
//   `COMMHUB_MCP_SERVER_POOL=0` 一键退回旧行为（每次新建，不复用），线上出问题不必回滚版本。
export type CreateServerOptions = {
  /** 令牌绑定的网络（节点令牌/网络令牌），工具层据此收窄读范围。 */
  enforceNetworkId: string | null | undefined;
  /** 令牌代表的用户（人类令牌）。 */
  enforceUserId: string | null | undefined;
  /** 令牌代表的节点别名（节点令牌）。 */
  callerAlias: string | null | undefined;
  /** 令牌是不是节点令牌（决定 from 身份与工具可见性）。 */
  callerTokenIsNetwork: boolean;
  /** 令牌 id：工具层用它判「这条收件箱是不是我自己的」。 */
  callerTokenId: string | null | undefined;
  /** 是否额外列出协议工具（X-Anet-Tools: all）。 */
  includeProtocolTools: boolean;
  /** 令牌自称的节点身份与绑定不符（已拒绝）。 */
  callerIdentityRejected: boolean;
  enableJsonResponse: boolean;
};

/**
 * 缓存键的字段清单 = CreateServerOptions 的**全部**字段。
 * 加参数却忘了加进键里，会让「A 的实例服务 B 的请求」——所以键从这一份清单生成，
 * 并有一条断言把「对象字段数/字段名」和这份清单钉在一起（见 mcp-server-pool-http.test.ts）。
 */
export const CREATE_SERVER_FIELDS = [
  "enforceNetworkId", "enforceUserId", "callerAlias",
  "callerTokenIsNetwork", "callerTokenId", "includeProtocolTools", "callerIdentityRejected", "enableJsonResponse",
] as const;

/** 池子上限：`COMMHUB_MCP_SERVER_POOL_MAX` 可调；每实例内存见 PR 描述。 */
function serverPoolMax(): number {
  const raw = Number(process.env.COMMHUB_MCP_SERVER_POOL_MAX);
  return Number.isFinite(raw) && raw > 0 ? Math.min(Math.round(raw), 4096) : 64;
}

/**
 * 复用池开关。**默认关闭**（未设置 = 旧行为：每次新建）。
 * 2026-11-23 负责人定：首版发版本身零行为变化，线上由启动脚本显式 `COMMHUB_MCP_SERVER_POOL=1` 打开；
 * 出问题去掉这一行重启即可。`0/false/off` 也都表示关闭。
 */
function serverPoolEnabled(): boolean {
  const raw = (process.env.COMMHUB_MCP_SERVER_POOL ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on" || raw === "yes";
}

/** key → 空闲实例栈；`lruKeys` 按「最近一次放回」排序（队尾最新），淘汰从队头取。 */
const idleByKey = new Map<string, McpServer[]>();
const lruKeys: string[] = [];
let serverPoolSize = 0;
let serverCreated = 0;
let serverReused = 0;
let serverEvicted = 0;

function dropKey(key: string): void {
  idleByKey.delete(key);
  const i = lruKeys.indexOf(key);
  if (i >= 0) lruKeys.splice(i, 1);
}

/** 淘汰最久没被用过的那个 key 的一个实例（LRU）；返回是否真的淘汰了。 */
function evictOldest(): boolean {
  while (lruKeys.length) {
    const key = lruKeys[0];
    const list = idleByKey.get(key);
    if (!list || !list.length) { dropKey(key); continue; }
    list.pop();
    serverPoolSize--;
    serverEvicted++;
    if (!list.length) dropKey(key);
    else {
      // 这个 key 还有实例，但这一台被淘汰了 —— 把 key 移到队尾（它刚被处理过）
      lruKeys.shift(); lruKeys.push(key);
    }
    return true;
  }
  return false;
}

/** 键 = 清单里的字段按固定顺序取值（与 createServer 是同一个对象，不会漏字段）。 */
export function poolKeyOf(o: CreateServerOptions): string {
  return JSON.stringify(CREATE_SERVER_FIELDS.map(f => o[f]));
}

/** 取一台该上下文可用的 McpServer：池里有空闲的就复用，没有就新建。 */
function acquireServer(opts: CreateServerOptions): { server: McpServer; key: string } {
  const key = poolKeyOf(opts);
  if (!serverPoolEnabled()) { serverCreated++; return { server: createServer(opts), key }; }
  const list = idleByKey.get(key);
  const server = list && list.length ? list.pop()! : null;
  if (server) {
    serverPoolSize--; serverReused++;
    if (!list!.length) dropKey(key);
    else { const i = lruKeys.indexOf(key); if (i >= 0) { lruKeys.splice(i, 1); lruKeys.push(key); } }
    return { server, key };
  }
  serverCreated++;
  return { server: createServer(opts), key };
}

/** 一次请求结束后把 server 放回池（超过上限就丢弃，交给 GC）。 */
function releaseServer(key: string, server: McpServer): void {
  if (!serverPoolEnabled()) return;
  // 每次放回时重读上限：运维可以热调 env（下次释放生效）。
  // 满了就先淘汰最久没用的一个 key（LRU）——否则先到的 64 个身份会永久占坑，
  // 线上 455 个会话的其余身份永远拿不到复用。
  while (serverPoolSize >= serverPoolMax() && evictOldest()) { /* 继续淘汰到低于上限 */ }
  if (serverPoolSize >= serverPoolMax()) return; // 池子里一个都淘汰不掉（理论上不会）
  const list = idleByKey.get(key);
  if (list) list.push(server);
  else { idleByKey.set(key, [server]); lruKeys.push(key); }
  serverPoolSize++;
}

/**
 * 这台实例能不能回池：只有「正常应答（非 5xx）」才算状态可信。
 * 抛异常的那条路径根本走不到这里（catch 里直接丢弃）。
 */
export function shouldPoolServer(res: { status: number } | null | undefined): boolean {
  return !!res && res.status < 500;
}

/** 只读：池子/复用计数（只观测，不参与任何决策）。 */
export function mcpServerPoolStats(): { pooled: number; created: number; reused: number; evicted: number; max: number; enabled: boolean } {
  return { pooled: serverPoolSize, created: serverCreated, reused: serverReused, evicted: serverEvicted, max: serverPoolMax(), enabled: serverPoolEnabled() };
}

export function createServer(o: CreateServerOptions): McpServer {
  const server = new McpServer({
    name: "commhub",
    version: "0.5.0",
  });
  registerTools(server, undefined, o.enforceNetworkId, o.enforceUserId, o.callerAlias, o.callerTokenIsNetwork, o.callerTokenId, { includeProtocol: o.includeProtocolTools }, o.callerIdentityRejected);
  return server;
}

// ── Auth helper ─────────────────────────────────────
type RequestTokenOptions = { allowQueryToken?: boolean };

function requestToken(req: Request, options: RequestTokenOptions = {}): string {
  const header = req.headers.get("Authorization")?.replace("Bearer ", "");
  if (options.allowQueryToken === false) return header || "";
  const url = new URL(req.url);
  return header || url.searchParams.get("token") || "";
}

function isLegacyAuthToken(req: Request, options: RequestTokenOptions = {}): boolean {
  const token = requestToken(req, options);
  return !!AUTH_TOKEN && token === AUTH_TOKEN;
}

function requireAuth(req: Request, options: RequestTokenOptions = {}): Response | null {
  const token = requestToken(req, options);

  // V3: check api_tokens first
  if (token) {
    const resolved = resolveToken(token);
    if (resolved) return null; // valid user token
  }

  // Legacy: check global COMMHUB_AUTH_TOKEN
  if (!AUTH_TOKEN && DEV_OPEN) return null; // explicit local/dev open mode
  if (token === AUTH_TOKEN) {
    const u = new URL(req.url);
    const readOnlyApi = u.pathname.startsWith("/api/") && (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS");
    if (!readOnlyApi) return Response.json({ ok: false, error: "master-token auth is deprecated; use admin utok_" }, { status: 401 });
    if (!masterTokenDeprecationLogged) {
      console.warn("[commhub] master-token auth is deprecated and will be removed in v1.0. See RFC-001.");
      masterTokenDeprecationLogged = true;
    }
    return null;
  }

  // #488 —— 令牌存在但因主人的成员身份被拒:说清楚为什么(reason + hint),节点日志里一眼看懂为什么掉线。
  return Response.json({ error: "unauthorized", ...(tokenRejection(token) ?? {}) }, { status: 401 });
}

/** COMMHUB_ALLOWED_PEER_IPS（逗号分隔）。回环地址（127.0.0.0/8、::1）永远放行；拿不到对端地址时放行（不误伤）。 */
const ALLOWED_PEER_IPS: Set<string> | null = (() => {
  const raw = process.env.COMMHUB_ALLOWED_PEER_IPS?.trim();
  return raw ? new Set(raw.split(",").map(s => normalizePeerIp(s.trim())).filter(Boolean)) : null;
})();
export function peerAllowed(peer: string | null, allowed: Set<string> | null = ALLOWED_PEER_IPS): boolean {
  if (!allowed) return true;
  const ip = normalizePeerIp(peer);
  if (!ip) return true;
  if (ip === "::1" || ip.startsWith("127.")) return true;
  return allowed.has(ip);
}

/**
 * COMMHUB_REGISTRATION=closed —— 关掉公开注册（POST /api/auth/register 回 403 registration_closed）。
 * 不设 / 其它值 = 开放（旧行为）。第一个用户（自动成为 admin）不受影响：库里还没有用户时照常放行。
 */
function registrationClosed(): boolean {
  if (registrationMode() !== "closed") return false;
  if (isCloudMode()) return true;
  return !!db.get<{ ok: number }>("SELECT 1 AS ok FROM users LIMIT 1");
}

function getClientIP(req: Request, server?: any): string {
  const direct = server?.requestIP?.(req)?.address;
  if (direct) return direct;
  const fwd = req.headers.get("x-forwarded-for");
  return fwd ? fwd.split(",")[0].trim() : (req.headers.get("x-real-ip") ?? "unknown");
}

// #507 — what identifies one node-scoped SSE connection (no tokens). instance_id is
// optional and client-supplied (`X-Anet-Instance-Id` header or `?instance_id=`); no
// released agent-node sends it yet, so absence means "unknown instance".
const INSTANCE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
function nodeSubscriberInfo(req: Request, server: any, tokenId: string | null, alias: string, networkId: string) {
  const rawInstance = req.headers.get("x-anet-instance-id") ?? new URL(req.url).searchParams.get("instance_id");
  const instanceId = rawInstance && INSTANCE_ID_RE.test(rawInstance) ? rawInstance : null;
  const direct = server?.requestIP?.(req);
  const fwd = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  const hop = direct?.address ? `${direct.address}:${direct.port}` : null;
  const remote = fwd ? `${fwd}${hop ? ` via ${hop}` : ""}` : hop;
  const bound = tokenId
    ? db.get<{ bound_node_id: string | null }>("SELECT bound_node_id FROM api_tokens WHERE token_id = ?1", tokenId)?.bound_node_id ?? null
    : null;
  const nodeId = bound ?? db.get<{ node_id: string | null }>("SELECT node_id FROM sessions WHERE alias = ?1 AND network_id = ?2", alias, networkId)?.node_id ?? null;
  return { nodeId, instanceId, remote, userAgent: req.headers.get("user-agent")?.slice(0, 200) ?? null };
}

// The stream belongs to a node id, not a name. A session that never stored
// node_id still owns its stream when this network has exactly one nodes row
// for the alias. Null does not match null.
function streamOwnerNodeId(alias: string, networkId: string): string | null {
  const fromSession = db.get<{ node_id: string | null }>("SELECT node_id FROM sessions WHERE alias = ?1 AND network_id = ?2", alias, networkId)?.node_id ?? null;
  if (fromSession) return fromSession;
  const rows = db.all<{ node_id: string }>("SELECT node_id FROM nodes WHERE alias = ?1 AND network_id = ?2", alias, networkId);
  return rows.length === 1 ? rows[0].node_id : null;
}

/**
 * 2026-10-31 —— 把 IPv4-mapped IPv6 折回 IPv4：`::ffff:1.2.3.4` ⇒ `1.2.3.4`。
 *
 * 为什么必须折：allowlist 是人手写的（通常写 IPv4），而 socket 地址在双栈监听下
 * 常常是 `::ffff:` 形式 ⇒ 同一台机器在两个字符串下被判成两回事。
 * 这属于「两个生产者、不同字符串」那一族：判据一样，字面不同 ⇒ 永远不相等。
 * 方向是**少给**（不匹配 ⇒ 拒绝），所以它是 fail-closed 的静默锁死，而不是越权。
 */
export function normalizeRequestIp(ip: string): string {
  const s = (ip || "").trim().toLowerCase();
  const m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  return m ? m[1] : s;
}

/** 允许清单判定（纯函数，供测试直接钉方向）：空清单 = 只允许本机。 */
export function ipAllowedBy(ip: string, allowlist: ReadonlySet<string>): boolean {
  const n = normalizeRequestIp(ip);
  if (isLocalhostIP(n) || isLocalhostIP((ip || "").trim().toLowerCase())) return true;
  return allowlist.has(n);
}

function isLocalhostIP(ip: string): boolean {
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1" || ip === "localhost";
}

// Normalize the raw `agent` field into a canonical runtime identifier for the
// dashboard's Runtime badge. Returns null for unknown/absent agents so the
// frontend can fall back to a placeholder.
const normalizeRuntime = normalizeSessionRuntime;

function isTmuxAllowedIP(ip: string): boolean {
  return ipAllowedBy(ip, TMUX_ALLOWLIST);
}

// 节点令牌(ntok_ / 邀请码令牌,api_tokens.network_id 非空)是一个节点在一个网络里的身份。
// resolveToken 把它解析成「签发它的用户」,但它**不继承**那个用户的账号权限与 Hub 管理员身份:
// 账号 / 令牌 / 网络与成员管理只接受用户令牌,管理员判定一律要求用户令牌。
// 生产上几乎所有节点令牌都由管理员签发 —— 不这样做,任何一个节点都等于管理员。
function isNodeCredential(resolved: { networkId: string | null } | null | undefined): boolean {
  return !!resolved?.networkId;
}
// 人员列表的在线点:某人的第一条用户流连上 / 最后一条断开时,推给他所在每个网络里其他连着用户流的成员。
// 收件人本来就是该网络成员(用户流入口按成员资格鉴权),与 GET /api/networks/:id/humans 同一可见范围。
// 字段叫 member_user_id:pushUserEvent 会把 user_id 写成**收件人**自己。
onUserPresenceChange((userId, online, lastSeenAt) => {
  const nets = db.all<{ network_id: string }>("SELECT network_id FROM network_members WHERE user_id = ?1", userId);
  for (const { network_id } of nets) {
    pushUserEventToNetwork(network_id, { type: "member_presence", member_user_id: userId, online, last_seen_at: lastSeenAt }, userId);
  }
});

function isHubAdminCredential(resolved: { networkId: string | null; user: { role: string } } | null | undefined): boolean {
  return !!resolved && !resolved.networkId && resolved.user.role === "admin";
}
// 节点改名(`anet node rename` 用节点自己的 ntok 驱动 2PC):节点令牌只能改**它自己**——
// 绑定网络内、old_alias 就是令牌所代表的那个节点。改别的节点、别的网络仍然要用户令牌。
function nodeTokenAlias(resolved: { tokenName: string | null }): string | null {
  return resolved.tokenName?.startsWith("node:") ? resolved.tokenName.slice("node:".length) : null;
}
function resolvedNodeAlias(resolved: { networkId: string | null; tokenName: string | null; tokenId?: string | null }): string | null {
  if (!resolved.tokenId) return nodeTokenAlias(resolved);
  const caller = resolveNodeCaller(resolved.tokenId);
  if (!caller.ok) return null;
  if (resolved.networkId && caller.networkId !== resolved.networkId) return null;
  return caller.alias;
}
function nodeMayRename(resolved: { networkId: string | null; tokenName: string | null; tokenId?: string | null }, networkId: unknown, oldAlias: unknown): boolean {
  if (!resolved.networkId) return true;
  return networkId === resolved.networkId && typeof oldAlias === "string" && oldAlias === resolvedNodeAlias(resolved);
}
function nodeMayRenameTxn(resolved: { networkId: string | null; tokenName: string | null; tokenId?: string | null }, txnId: unknown): boolean {
  if (!resolved.networkId) return true;
  if (typeof txnId !== "string") return false;
  const txn = db.get<{ network_id: string; old_alias: string; new_alias: string }>("SELECT network_id, old_alias, new_alias FROM rename_txn WHERE txn_id = ?1", txnId);
  if (!txn || txn.network_id !== resolved.networkId) return false;
  // commit 前后令牌名可能已被改成新 alias(api_tokens.name 跟随改名),两个都算它自己。
  const self = resolvedNodeAlias(resolved);
  return self === txn.old_alias || self === txn.new_alias;
}

// 登录会话闲置过期(auth.ts sessionIdleDays):resolveToken 把过期令牌当作不存在,各端点于是回各自的
// 401("invalid token" / "unauthorized" / "auth required" …)。客户端要据此提示「登录已过期」而不是
// 「令牌无效」,所以在唯一的出口处统一改写:请求带的令牌恰好是一个已闲置过期的会话令牌时,
// 401 的正文换成 { error: "token_expired" }。状态码不变;只在已经是 401 时才多查一次库。
function explainExpiredSession(req: Request, res: Response | undefined): Response | undefined {
  if (!res || res.status !== 401) return res;
  const token = requestToken(req);
  if (!token || !isExpiredSessionToken(token)) return res;
  return withCors(req, Response.json(
    { ok: false, error: "token_expired", message: "login session expired after inactivity; sign in again" },
    { status: 401 },
  ));
}

// 上传文件的归属网络记在磁盘索引 <uploadsRoot>/.index/<file_id>.json 的 network_id 里,不在库里。
// 管理员删空网络前要数它:目录不存在就是 0;目录读不了就抛(不能把「数不了」当成「没有」)。
function countNetworkUploads(networkId: string): number {
  const dir = pathJoin(getUploadsRoot(), ".index");
  let names: string[];
  try { names = readdirSync(dir); } catch (e: any) { if (e?.code === "ENOENT") return 0; throw e; }
  let count = 0;
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      if (JSON.parse(readFileSync(pathJoin(dir, name), "utf8"))?.network_id === networkId) count++;
    } catch {}
  }
  return count;
}

// RFC-041(#487):节点令牌的一次 REST 写 / 订阅先按 node-permissions.ts 判。用户令牌 → null(不判)。
/** #2969 续 —— 会被 REST 写白名单检查的方法。GET / HEAD / OPTIONS 永远不在此列。 */
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function restNodeDenied(req: Request, restAuth: { networkId: string | null; tokenId: string | null } | null, route: string, verdictOf: (id: NodeIdentity) => Verdict): Response | null {
  if (!restAuth?.networkId) return null;
  const id = nodeIdentity(restAuth.tokenId, restAuth.networkId);
  if (!id) return null;
  const verdict = verdictOf(id);
  return nodeDecide(id, route, verdict) ? withCors(req, Response.json(nodePermissionDeniedBody(verdict!.reason, route), { status: 403 })) : null;
}
/** 收件白名单的发件人：网络绑定令牌 = 节点；用户令牌 = 人；没有身份 = legacy。 */
function restInboxSender(_req: Request, restAuth: { networkId: string | null; tokenId: string | null; userId?: string | null; username?: string | null } | null): InboxSender {
  return inboxSenderFromAuth({
    isNodeToken: !!restAuth?.networkId, tokenId: restAuth?.tokenId ?? null, boundNetworkId: restAuth?.networkId ?? null,
    userId: restAuth?.userId ?? null, username: restAuth?.username ?? null,
  });
}
/** 写别的节点 = 只有人能做;写自己 = 只看模式。 */
const nodeTargetVerdict = (targetNodeId: string) => (id: NodeIdentity): Verdict =>
  id.nodeId && id.nodeId === targetNodeId ? writeVerdict(id, targetNodeId) : humanOnlyVerdict(id, targetNodeId);

/**
 * 单节点读写的部门范围拦截（#3665 第二步，HTTP 层强制，不止纯函数/列表过滤）。
 * 只对「人类用户令牌 + 被明确授了部门范围管理」的调用者生效：
 *   · 节点令牌（restAuth.networkId 有值）、owner/admin、没有任何 manage_nodes 授权的人 ⇒ 不额外拦，
 *     原有的 canRestWriteNetwork / canRestWriteNodeSecurity 等判定已经够了；
 *   · 部门范围管理者访问范围外（或无部门）的节点 ⇒ 403 out_of_scope（不是 404，不装作不存在）。
 */
/** #5975 防孤儿：授出 node_lifecycle 的人类授权人（非 viewer）可直接管理其代理创建的子节点。 */
function isActiveGrantorHuman(
  auth: { userId?: string | null; networkId: string | null } | null,
  createdByGrantBy: string | null | undefined,
  role: string | null,
  hubAdmin = false,
): boolean {
  return !!(
    auth?.userId
    && !auth.networkId
    && createdByGrantBy
    && createdByGrantBy === auth.userId
    && (hubAdmin || (role && role !== "viewer"))
  );
}

function userDeptScopeDenied(req: Request, restAuth: { userId?: string | null; networkId: string | null; isNodeChild?: boolean } | null, node: { network_id?: string | null; department_id?: string | null; created_by_grant_by?: string | null }): Response | null {
  if (!restAuth?.userId || restAuth.networkId) return null;
  const netId = node.network_id;
  if (!netId) return null;
  const role = restCallerNetworkRole(restAuth, netId);
  // 2026-11-26（cc123）：管理员也要收窄 —— App 的「管理范围：仅某部门」卡片只对管理员显示，
  // 原来这里放行全部 admin，等于这项设置从来不生效。没有任何部门授权的管理员（默认）仍是全网。
  if (role === "owner") return null;
  if (isActiveGrantorHuman(restAuth, node.created_by_grant_by, role)) return null;
  const scope = userManageScope(netId, restAuth.userId);
  if (canUserManageNode(scope, node.department_id ?? null)) return null;
  return withCors(req, Response.json({ ok: false, error: "out_of_scope", message: "this node is outside the departments you manage" }, { status: 403 }));
}

function tokenUsageNodeExists(netId: string, nodeId: string): boolean {
  return Boolean(db.get("SELECT 1 AS ok FROM nodes WHERE network_id = ?1 AND node_id = ?2 LIMIT 1", netId, nodeId))
    || Boolean(db.get("SELECT 1 AS ok FROM sessions WHERE network_id = ?1 AND node_id = ?2 LIMIT 1", netId, nodeId));
}

/**
 * #6403 — Resolve the caller's strict visible node set for `GET /api/token-usage`
 * in `netId`, mirroring `GET /api/nodes` visibility 1:1:
 *   - Global Hub admin / network owner / unrestricted admin without dept narrowing -> `allowedNodeIds = null` (`level: "network"`)
 *   - Restricted member (`agent_access !== "all"`) and/or department-scoped role (`userManageScope`) -> `Set<string>` (`level: "scoped"`)
 */
function resolveTokenUsageScope(
  netId: string,
  resolved: NonNullable<ReturnType<typeof resolveToken>>,
  restScope: RestNetworkScope,
  isHubAdmin: boolean,
): { allowedNodeIds: Set<string> | null; level: "network" | "scoped"; visibleNodeCount: number } {
  const userId = resolved.user.user_id;
  const role = resolvedCallerNetworkRole(resolved, netId);
  const isRestricted = !isHubAdmin && (
    Boolean(restScope.agentRestriction?.networkIds.includes(netId))
    || isAgentRestricted(userId, netId)
  );
  const deptScope = (!isHubAdmin && role !== "owner") ? userManageScope(netId, userId) : null;
  const hasDeptNarrowing = Boolean(deptScope && deptScope.kind === "departments" && deptScope.deptIds.size > 0);

  if (isHubAdmin || role === "owner" || (!isRestricted && !hasDeptNarrowing)) {
    const row = db.get<{ c: number | string }>("SELECT COUNT(*) AS c FROM nodes WHERE network_id = ?1", netId);
    return { allowedNodeIds: null, level: "network", visibleNodeCount: Number(row?.c ?? 0) };
  }

  const nodeRows = db.all<{ node_id: string; alias: string | null; department_id: string | null; created_by_grant_by: string | null }>(
    "SELECT node_id, alias, department_id, created_by_grant_by FROM nodes WHERE network_id = ?1",
    netId,
  );
  const visible = isRestricted ? visibleAgents(userId, netId) : null;
  const visibleNodeSet = visible ? new Set(visible.nodeIds) : null;
  const visibleAliasSet = visible ? new Set(visible.aliases) : null;

  const allowed = new Set<string>();
  for (const r of nodeRows) {
    if (visibleNodeSet && visibleAliasSet) {
      const aliasMatched = typeof r.alias === "string" && r.alias.length > 0 && visibleAliasSet.has(r.alias);
      if (!visibleNodeSet.has(r.node_id) && !aliasMatched) continue;
    }
    if (hasDeptNarrowing && deptScope) {
      const grantedBySelf = !resolved.networkId && !!r.created_by_grant_by && r.created_by_grant_by === userId;
      if (!canUserManageNode(deptScope, r.department_id ?? null) && !grantedBySelf) continue;
    }
    allowed.add(r.node_id);
  }
  if (visibleNodeSet && !hasDeptNarrowing) {
    for (const nid of visibleNodeSet) allowed.add(nid);
  }
  return { allowedNodeIds: allowed, level: "scoped", visibleNodeCount: allowed.size };
}

function userTokenRequired(req: Request): Response {
  return withCors(req, Response.json({ ok: false, error: "user_token_required", message: "this endpoint acts on a user account; node tokens cannot use it" }, { status: 403 }));
}

function requireAdminAuth(req: Request): Response | null {
  const token = requestToken(req);
  if (!token) return Response.json({ ok: false, error: "auth required" }, { status: 401 });
  const resolved = resolveToken(token);
  if (!resolved) return Response.json({ ok: false, error: "invalid token", ...(tokenRejection(token) ?? {}) }, { status: 401 });
  if (!isHubAdminCredential(resolved)) return Response.json({ ok: false, error: "admin required" }, { status: 403 });
  return null;
}

function requireTmuxAccess(req: Request, server?: any): Response | null {
  if (!TMUX_ENABLED) return Response.json({ ok: false, error: "tmux disabled" }, { status: 404 });
  const ip = getClientIP(req, server);
  if (!isTmuxAllowedIP(ip)) return Response.json({ ok: false, error: "tmux access denied from this ip" }, { status: 403 });
  return requireAdminAuth(req);
}

// Extract user + network + token-binding identity from request token.
// #5975 红线 ①：isNodeChild 在鉴权源头统一携带，供 restCallerNetworkRole / network-scope.ts 统一封顶。
function resolveRequestAuth(req: Request, options: RequestTokenOptions = {}): { userId: string; networkId: string | null; username: string; tokenName: string | null; tokenId: string | null; boundNodeId: string | null; isNodeChild: boolean } | null {
  const token = requestToken(req, options);
  if (!token) return null;
  const resolved = resolveToken(token);
  if (!resolved) return null;
  return { userId: resolved.user.user_id, networkId: resolved.networkId, username: resolved.user.username, tokenName: resolved.tokenName, tokenId: resolved.tokenId, boundNodeId: resolved.boundNodeId ?? null, isNodeChild: !!resolved.isNodeChild };
}

function restCallerNetworkRole(
  auth: { userId?: string | null; isNodeChild?: boolean } | null | undefined,
  networkId: string | null | undefined,
): string | null {
  return getEffectiveNetworkRole(auth, networkId);
}

function resolvedCallerNetworkRole(
  resolved: { user: { user_id: string }; isNodeChild?: boolean } | null | undefined,
  networkId: string | null | undefined,
): string | null {
  return resolved ? getEffectiveNetworkRole({ userId: resolved.user.user_id, isNodeChild: resolved.isNodeChild }, networkId) : null;
}

function resolveSideThreadActor(req: Request, auth: ReturnType<typeof resolveRequestAuth>, isAdmin: boolean): SideThreadActor | null {
  // Legacy master and DEV_OPEN cannot own durable records because neither
  // supplies a stable per-user identity for later window hydration.
  if (!auth?.userId || !auth.tokenId) return null;
  const nodeCredential = requestToken(req).startsWith("ntok_");
  const tokenRow = nodeCredential
    ? db.get<{ bound_node_id: string | null }>("SELECT bound_node_id FROM api_tokens WHERE token_id = ?1", auth.tokenId)
    : null;
  return {
    userId: auth.userId,
    username: auth.username,
    tokenId: auth.tokenId,
    kind: nodeCredential ? "node" : "user",
    ...(auth.networkId ? { boundNetworkId: auth.networkId } : {}),
    ...(tokenRow?.bound_node_id ? { boundNodeId: tokenRow.bound_node_id } : {}),
    isAdmin,
  };
}

// #503 — the credential kinds that authorization decisions branch on.
// Resolved once per request at the handler, so the authz helpers stay
// pure functions of (principal, entry) and every credential kind is a
// directly constructible test input instead of a hand-assembled Request.
export type Principal =
  | { kind: "anonymous" }
  | { kind: "dev-open-anon" }
  | { kind: "legacy-master" }
  | { kind: "utok"; userId: string; username: string; isAdmin: false }
  | { kind: "ntok"; userId: string; boundNetworkId: string }
  | { kind: "admin-utok"; userId: string; username: string };

export function resolvePrincipal(req: Request, options: RequestTokenOptions = {}): Principal {
  const authCtx = resolveRequestAuth(req, options);
  if (!authCtx) {
    if (isLegacyAuthToken(req, options)) return { kind: "legacy-master" };
    if (DEV_OPEN) return { kind: "dev-open-anon" };
    return { kind: "anonymous" };
  }
  const token = requestToken(req, options);
  const resolved = token ? resolveToken(token) : null;
  const isAdmin = !!resolved && resolved.user.role === "admin";
  // Bound network wins over admin classification: a ntok_ issued BY an
  // admin is still a ntok_, and its bound scope defines its identity.
  // Inverting this order would silently re-grant every production agent
  // node cross-network read, since production node tokens resolve to an
  // admin user (see the 生产影响 note on authorizeFileDownload).
  if (authCtx.networkId) return { kind: "ntok", userId: authCtx.userId, boundNetworkId: authCtx.networkId };
  if (isAdmin) return { kind: "admin-utok", userId: authCtx.userId, username: authCtx.username };
  return { kind: "utok", userId: authCtx.userId, username: authCtx.username, isAdmin: false };
}

// #503 — coerce the on-disk (untrusted, hand-editable) index entry into
// the shape the authz helper reasons about. Every `typeof` narrowing for
// these two fields lives here and nowhere else, so the authz rules can be
// read as rules rather than as string-checks.
function resolveCallerStorageRoute(
  req: Request,
  url: URL,
  authCtx: { tokenId?: string; networkId?: string | null } | null,
): StorageRouteOptions {
  const routePreference = parseStorageRoutePreference(
    req.headers.get("x-anet-storage-route") ?? url.searchParams.get("storage_route"),
  );
  let callerCloud = parseStorageCallerCloud(req.headers.get("x-anet-caller-cloud"));
  if (!callerCloud && authCtx?.networkId && authCtx.tokenId) {
    try {
      const tok = db.get<{ bound_node_id: string | null }>(
        "SELECT bound_node_id FROM api_tokens WHERE token_id = ?1",
        authCtx.tokenId,
      );
      if (tok?.bound_node_id) {
        const sess = db.get<{ hostname: string | null }>(
          "SELECT hostname FROM sessions WHERE node_id = ?1 AND network_id = ?2 ORDER BY last_seen_at DESC LIMIT 1",
          tok.bound_node_id,
          authCtx.networkId,
        );
        if (isAwsEc2Hostname(sess?.hostname)) {
          callerCloud = "aws";
        }
      }
    } catch {
      /* best-effort routing hint; never break upload/download */
    }
  }
  return {
    ...(callerCloud ? { callerCloud } : {}),
    routePreference,
  };
}

export function normalizeEntry(
  entry: { owner_id?: unknown; network_id?: unknown; scope?: unknown },
): { ownerId: string | null; networkId: string | null; dmScoped?: true } {
  const ownerId = typeof entry.owner_id === "string" && entry.owner_id.length > 0
    ? entry.owner_id
    : null;
  const networkId = typeof entry.network_id === "string" && entry.network_id.length > 0
    ? entry.network_id
    : null;
  // dmScoped 只在是私信文件时出现:其余条目的形状与之前逐字相同。
  return { ownerId, networkId, ...(entry.scope === DM_FILE_SCOPE ? { dmScoped: true as const } : {}) };
}

// #495/#503 — shared authorization gate for /api/files/:file_id downloads.
// Called from the GET handler and any future HEAD/Range/dashboard-proxy
// entry so the allow-list can't drift between methods (通信龙 clause 2:
// "授权若只在 GET 分支实现, HEAD 或 Range 走别路径 = 等于没修").
//
// Returns true if the caller may read this entry; false otherwise. The
// caller emits 404 on false — never 403; 403 would leak that the
// file_id exists and enables enumeration.
//
// Allow-list — network scope enforced by #503:
//   - Legacy master AUTH_TOKEN (RFC-001 read-only) → allow.
//   - admin utok_ → allow (mirrors requireAdminAuth).
//   - entry.network_id present → caller must belong to THAT network:
//     ntok_ must be bound to it; utok_ must hold any role in it
//     (viewer included — viewer is read-only, and a viewer who can see
//     a task but not open its attachment is a broken product).
//   - entry.network_id absent (legacy / unattributed) → the pre-#503
//     rules stand unchanged: owner match, or null owner_id + DEV_OPEN.
//   - entry.dmScoped (uploaded with ?purpose=dm — its first use is a
//     human DM) → only the uploader and the users on either side of a DM
//     that carries it (human-dm.ts dmParticipantSeesFile). Other members of
//     the network and node tokens (agents) are denied. admin-utok and the
//     legacy master token still pass above, as for every other file.
//     Files uploaded any other way never become DM-scoped, including when
//     they are later forwarded into a DM.
//     RFC-042 (#457, group messages): a DM-scoped file is also readable by
//     the CURRENT members of a chat group with a message carrying it
//     (group-messages.ts groupMemberSeesFile); the same widening applies to
//     restricted members below. Removed members lose it immediately.
//   - Everything else → deny (404). New uploads in production always
//     carry a truthy owner_id (requireAuth blocks the null-owner-
//     producing path when DEV_OPEN=off and no legacy master token is
//     configured), so denying null-owner in production closes the
//     enumeration vector for legacy blobs without breaking new uploads.
//
// 生产影响: 新的 ntok 归属文件走 network gate, admin 签发的 ntok 也走 gate
// (kind='ntok' 分类优先绑定). 98 历史文件无 network_id 走老文件兼容分支
// (owner/admin 可读, 存量行为不变).
//
// 行为变更: admin 的节点令牌 (ntok_) 失去它今天拥有的跨网络读权. 生产今天
// 所有文件在同一 network → 无实际影响, 但语义变更须明写, 不能悄悄发生.
export function authorizeFileDownload(
  principal: Principal,
  entry: { ownerId: string | null; networkId: string | null; dmScoped?: boolean },
  fileId?: string,
): boolean {
  if (principal.kind === "legacy-master") return true;
  if (principal.kind === "admin-utok") return true;

  if (entry.networkId !== null) {
    if (principal.kind === "anonymous" || principal.kind === "dev-open-anon") return false;
    if (principal.kind === "ntok") return principal.boundNetworkId === entry.networkId && !entry.dmScoped;
    if (!getUserNetworkRole(principal.userId, entry.networkId)) return false;
    // 私信文件:只看是不是这段私信里的人,与受限 / 不受限无关。
    if (entry.dmScoped) {
      if (entry.ownerId !== null && entry.ownerId === principal.userId) return true;
      return !!fileId && (dmParticipantSeesFile(principal.userId, entry.networkId, fileId) || groupMemberSeesFile(principal.userId, entry.networkId, fileId));
    }
    // 多用户 Agent 权限:受限成员只能下载自己传的,或者出现在自己与授权 Agent 往来 / 自己收件箱 / 当前所在群聊里的文件。
    // #6407: 两个判定均为无副作用只读布尔函数，先查轻量的群聊部分索引可在群聊场景秒级短路，授权语义完全不变。
    if (!isAgentRestricted(principal.userId, entry.networkId)) return true;
    if (entry.ownerId !== null && entry.ownerId === principal.userId) return true;
    return !!fileId && (groupMemberSeesFile(principal.userId, entry.networkId, fileId) || restrictedMemberSeesFile(principal.userId, principal.username, entry.networkId, fileId));
  }

  if (principal.kind === "ntok" || principal.kind === "utok") {
    if (entry.ownerId !== null && principal.userId === entry.ownerId) return true;
  }
  // Kept env-gated rather than narrowed to kind==='dev-open-anon': the
  // pre-#503 rule allowed ANY caller to read a null-owner entry while
  // DEV_OPEN is on, and #503 is scoped to adding network scope, not to
  // tightening the local-dev carve-out.
  if (entry.ownerId === null && DEV_OPEN) return true;
  return false;
}

function authorizeSideThreadNode(actor: SideThreadActor, networkId: string, nodeId: string): boolean {
  const node = db.get<{ network_id: string | null; owner_user_id: string | null }>(
    "SELECT network_id, owner_user_id FROM nodes WHERE node_id = ?1", nodeId,
  );
  if (!node || node.network_id !== networkId) return false;
  if (!getUserNetworkRole(actor.userId, networkId)) return false;
  if (!node.owner_user_id || node.owner_user_id !== actor.userId) return false;
  if (actor.boundNetworkId && actor.boundNetworkId !== networkId) return false;
  if (actor.kind === "node" && actor.boundNodeId !== nodeId) return false;
  return true;
}

function resolveSideThreadCapabilityTarget(input: { actor: SideThreadActor; alias?: string; nodeId?: string; networkId?: string }): { nodeId: string; networkId: string } | undefined {
  if ((!input.alias && !input.nodeId) || (input.alias && input.nodeId)) return undefined;
  const networkId = input.actor.boundNetworkId ?? input.networkId;
  const params: unknown[] = [input.nodeId ?? input.alias];
  let sql = input.nodeId
    ? "SELECT node_id,network_id FROM nodes WHERE node_id=?1"
    : "SELECT node_id,network_id FROM nodes WHERE alias=?1";
  if (networkId) { params.push(networkId); sql += " AND network_id=?2"; }
  const authorized = db.all<{ node_id: string; network_id: string | null }>(sql, ...params)
    .filter(row => !!row.network_id && authorizeSideThreadNode(input.actor, row.network_id, row.node_id));
  if (authorized.length !== 1) return undefined;
  return { nodeId: authorized[0].node_id, networkId: authorized[0].network_id! };
}

function authorizeSideThreadAttachment(actor: SideThreadActor, networkId: string, ref: SideThreadAttachmentRef): boolean {
  if (!FILE_ID_REGEX.test(ref.fileId)) return false;
  const path = indexEntryPath(ref.fileId);
  if (!path || !existsSync(path)) return false;
  try {
    const entry = JSON.parse(readFileSync(path, "utf8"));
    if (!validateIndexEntry(entry) || entry.file_id !== ref.fileId) return false;
    if (entry.network_id !== networkId || entry.owner_id !== actor.userId) return false;
    if (!isValidCalendarBucket(entry.date_bucket)) return false;
    const storage = pathForExistingBlob(entry.date_bucket, entry.file_id, entry.ext);
    return isPathInsideUploadsRoot(storage.absolutePath) && existsSync(storage.absolutePath);
  } catch { return false; }
}

type ByteRange =
  | { ok: true; start: number; end: number; length: number }
  | { ok: false };

function parseSingleByteRange(rangeHeader: string | null, size: number): ByteRange | null {
  if (rangeHeader === null) return null;
  if (!Number.isSafeInteger(size) || size < 0) return { ok: false };
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) return { ok: false };
  const [, rawStart, rawEnd] = match;
  if (rawStart === "" && rawEnd === "") return { ok: false };

  let start: number;
  let end: number;
  if (rawStart === "") {
    const suffixLength = Number(rawEnd);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return { ok: false };
    if (size === 0) return { ok: false };
    start = Math.max(0, size - suffixLength);
    end = size - 1;
  } else {
    start = Number(rawStart);
    if (!Number.isSafeInteger(start) || start < 0) return { ok: false };
    if (start >= size) return { ok: false };
    if (rawEnd === "") {
      end = size - 1;
    } else {
      end = Number(rawEnd);
      if (!Number.isSafeInteger(end) || end < start) return { ok: false };
      end = Math.min(end, size - 1);
    }
  }

  return { ok: true, start, end, length: end - start + 1 };
}

function sqliteTime(date: Date): string {
  return date.toISOString().replace("T", " ").slice(0, 19);
}

function parseSqliteTime(value: string | null | undefined): number {
  if (!value) return 0;
  const normalized = value.includes("T") ? value : `${value.replace(" ", "T")}Z`;
  const ts = Date.parse(normalized);
  return Number.isFinite(ts) ? ts : 0;
}

function normalizeTaskBeforeCursor(value: string): string | null {
  const cursor = value.trim();
  if (!cursor) return null;
  const sqliteShape = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
  if (sqliteShape.test(cursor)) {
    const parsed = new Date(`${cursor.replace(" ", "T")}Z`);
    if (!Number.isFinite(parsed.getTime()) || sqliteTime(parsed) !== cursor) return null;
    return cursor;
  }
  const timestamp = Date.parse(cursor);
  if (!Number.isFinite(timestamp)) return null;
  return sqliteTime(new Date(timestamp));
}

function normalizeTaskBeforeTaskId(value: string): string | null {
  const taskId = value.trim();
  if (!taskId || taskId.length > 256 || /[\u0000-\u001f\u007f]/.test(taskId)) return null;
  return taskId;
}

function cpuPct(load: number | null | undefined, cores: number | null | undefined): number | null {
  if (typeof load !== "number" || typeof cores !== "number" || cores <= 0) return null;
  return Math.round((load / cores) * 1000) / 10;
}

function serverAlertLevel(row: any): { level: "green" | "yellow" | "red"; alerts: string[] } {
  const alerts: string[] = [];
  const pct = cpuPct(row?.cpu_load_1min, row?.cpu_cores);
  if (pct !== null && pct >= 80) alerts.push(`cpu ${pct}%`);
  if (typeof row?.mem_avail_gb === "number" && row.mem_avail_gb < 0.5) alerts.push(`memory ${row.mem_avail_gb}GB available`);
  if (typeof row?.disk_avail_gb === "number" && row.disk_avail_gb < 1) alerts.push(`disk ${row.disk_avail_gb}GB available`);
  if (alerts.length > 0) return { level: "red", alerts };

  if (pct !== null && pct >= 60) alerts.push(`cpu ${pct}%`);
  if (typeof row?.mem_avail_gb === "number" && row.mem_avail_gb < 1) alerts.push(`memory ${row.mem_avail_gb}GB available`);
  if (typeof row?.disk_avail_gb === "number" && row.disk_avail_gb < 5) alerts.push(`disk ${row.disk_avail_gb}GB available`);
  return { level: alerts.length > 0 ? "yellow" : "green", alerts };
}

function agentHealthChip(status: unknown, lastSeen: string | null | undefined): "online" | "offline" | "stale" {
  if (String(status || "").toLowerCase() === "offline") return "offline";
  const ts = parseSqliteTime(lastSeen);
  if (!ts || Date.now() - ts > 5 * 60 * 1000) return "stale";
  return "online";
}

function bucketTelemetry(rows: any[], fromMs: number, bucketMs: number) {
  const buckets = new Map<number, {
    ts: number;
    count: number;
    cpu_pct_sum: number;
    cpu_pct_count: number;
    cpu_load_sum: number;
    cpu_load_count: number;
    mem_avail_min: number | null;
    mem_used_max: number | null;
    disk_avail_min: number | null;
    disk_used_max: number | null;
  }>();

  for (const row of rows) {
    const ts = parseSqliteTime(row.created_at);
    if (!ts || ts < fromMs) continue;
    const bucketTs = Math.floor(ts / bucketMs) * bucketMs;
    const bucket = buckets.get(bucketTs) ?? {
      ts: bucketTs,
      count: 0,
      cpu_pct_sum: 0,
      cpu_pct_count: 0,
      cpu_load_sum: 0,
      cpu_load_count: 0,
      mem_avail_min: null,
      mem_used_max: null,
      disk_avail_min: null,
      disk_used_max: null,
    };
    bucket.count += 1;
    const pct = cpuPct(row.cpu_load_1min, row.cpu_cores);
    if (pct !== null) {
      bucket.cpu_pct_sum += pct;
      bucket.cpu_pct_count += 1;
    }
    if (typeof row.cpu_load_1min === "number") {
      bucket.cpu_load_sum += row.cpu_load_1min;
      bucket.cpu_load_count += 1;
    }
    if (typeof row.mem_avail_gb === "number") bucket.mem_avail_min = bucket.mem_avail_min === null ? row.mem_avail_gb : Math.min(bucket.mem_avail_min, row.mem_avail_gb);
    if (typeof row.mem_used_gb === "number") bucket.mem_used_max = bucket.mem_used_max === null ? row.mem_used_gb : Math.max(bucket.mem_used_max, row.mem_used_gb);
    if (typeof row.disk_avail_gb === "number") bucket.disk_avail_min = bucket.disk_avail_min === null ? row.disk_avail_gb : Math.min(bucket.disk_avail_min, row.disk_avail_gb);
    if (typeof row.disk_used_gb === "number") bucket.disk_used_max = bucket.disk_used_max === null ? row.disk_used_gb : Math.max(bucket.disk_used_max, row.disk_used_gb);
    buckets.set(bucketTs, bucket);
  }

  return Array.from(buckets.values())
    .sort((a, b) => a.ts - b.ts)
    .map((b) => ({
      ts: new Date(b.ts).toISOString(),
      count: b.count,
      cpu_pct: b.cpu_pct_count ? Math.round((b.cpu_pct_sum / b.cpu_pct_count) * 10) / 10 : null,
      cpu_load_1min: b.cpu_load_count ? Math.round((b.cpu_load_sum / b.cpu_load_count) * 100) / 100 : null,
      mem_avail_gb: b.mem_avail_min,
      mem_used_gb: b.mem_used_max,
      disk_avail_gb: b.disk_avail_min,
      disk_used_gb: b.disk_used_max,
    }));
}


type RestDeliveryTarget =
  | { state: "online"; alias: string; session: any }
  | { state: "offline"; alias: string; session: any; message: string }
  | { state: "not_found"; alias: string; message: string };

// Build this only after authorization and a network-scoped lookup succeeded.
// In particular, not-found and permission-denied responses must not become a
// cross-network alias/node enumeration oracle.
function restActualTo(target: Exclude<RestDeliveryTarget, { state: "not_found" }>, networkId: string | null) {
  return {
    alias: target.alias,
    to_node_id: target.session?.node_id ?? null,
    network_id: networkId,
  };
}

function resolveRestDeliveryTarget(alias: string, networkId: string | null): RestDeliveryTarget {
  const params: any[] = [alias];
  let sql = "SELECT status, updated_at, last_seen_at, node_id FROM sessions WHERE alias = ?1";
  if (networkId) {
    sql += " AND network_id = ?2";
    params.push(networkId);
  }
  const session = db.get<any>(sql, ...params);
  if (!session) {
    return { state: "not_found", alias, message: `alias not found: ${alias}` };
  }
  const lastSeen = session.last_seen_at || session.updated_at;
  const lastSeenAt = lastSeen ? new Date(String(lastSeen).replace(" ", "T") + "Z").getTime() : 0;
  const stale = !lastSeenAt || Date.now() - lastSeenAt > 5 * 60 * 1000;
  if (String(session.status || "").toLowerCase() === "offline" || stale) {
    return {
      state: "offline",
      alias,
      session,
      message: `alias is offline; task queued in inbox: ${alias}`,
    };
  }
  return { state: "online", alias, session };
}

function resolveRestNodeIdForAlias(alias: string, networkId: string | null): string | null {
  if (!alias || alias === "hub" || alias === "api") return null;
  const canonical = resolveCanonicalAlias(networkId, alias);
  const target = resolveRestDeliveryTarget(canonical.alias, networkId);
  return target.state === "not_found" ? null : (target.session?.node_id ?? null);
}

function withNetworkNameAlias<T extends { network_name?: unknown }>(row: T): T & { name: string | null } {
  return {
    ...row,
    // `network_name` is the canonical V3 storage/API field and remains for
    // existing CLI/Dashboard clients. `name` is the documented REST-friendly
    // compatibility alias; never let it drift or serialize as null when the
    // canonical NOT NULL field is present.
    name: typeof row.network_name === "string" ? row.network_name : null,
  };
}

// ── REST input schema ───────────────────────────────
// An agent grant on a same-named local node never grants a human's federated chat.
function addAgentTimelineScope(...args: Parameters<typeof agentTimelineScope>) {
  const sql = agentTimelineScope(...args);
  const [,params,scope] = args;
  const restricted = scope.agentRestriction?.networkIds;
  if (!restricted?.length) return sql;
  const ids = restricted.map(id => "?" + params.push(id));
  return sql + " AND NOT (from_node_id IS NULL AND substr(task_id,1,8)='fed_out_' AND network_id IN ("+ids.join(",")+"))";
}

const TaskSchema = z.object({
  alias: z.string().min(1).max(200),
  task: z.string().min(1).max(TASK_CONTENT_MAX),
  priority: z.enum(["high", "normal", "low"]).default("normal"),
  from: z.string().max(200).optional(),
  network_id: z.string().max(200).optional(),
  parent_task_id: z.string().max(200).optional(),
  ttl_seconds: z.number().min(1).max(86400).optional(),
  // #221 — top-level attachments mirror the MCP send_task tool. They are
  // merged into `meta.attachments` for persistence so the on-disk shape
  // stays unified regardless of transport (REST or MCP).
  attachments: z.any().optional(),
  meta: z.any().optional(),
  // #460 — dispatch even when the target reports a degraded health layer. Honoured for user
  // tokens only (a node token cannot override another node's health). Old clients never send it.
  force: z.boolean().optional(),
  // #5379 Phase 1 — place the newly queued task at the front of the target's inbox (human utok_ only).
  queue_mode: z.enum(["normal", "front"]).optional(),
});

/**
 * #460 — `{ degraded: [{ layer, label, reason, origin }] }` when the node's fresh health says a layer is down, else `{}`.
 *
 * `origin` 必带（2026-10-31）：`reason` 有两个生产者 —— 节点上报的摘要，与 Hub 合成的
 * `"unreachable"`。少了这一格，「节点说自己不可达」与「Hub 问不到节点」在响应里同形，
 * 而上游可以原样声明那个字面量，所以改名或拆 catch 都不构成判别力。
 */
function degradedField(h: ReturnType<typeof readNodeHealth>, streamDown?: "node" | "hub") {
  const layers: Array<{ layer: string; label: string; reason: string; origin: "node" | "hub" }> =
    degradedLayers(h?.health).map(({ layer, label, reason, origin }) => ({ layer, label, reason, origin }));
  // #3798 is display-only. Never feed this observation into the task dispatch guard.
  if (streamDown === "hub") layers.push({ layer: "task_sse", label: "任务通道已断开", reason: "sse_disconnected", origin: "hub" });
  if (streamDown === "node") layers.push({ layer: "task_sse", label: "任务通道重连中", reason: "sse_reconnecting", origin: "node" });
  return layers.length ? { degraded: layers } : {};
}

// Only expose observations on already-authorized rows. In particular, a node
// or a legacy alias resolver must not inherit its owner's network telemetry.
function canSeeTaskStreams(cred: { networkId: string | null; isNodeChild?: boolean; tokenId: string | null } | null, token?: string | null) {
  return !!cred && !cred.networkId && !cred.isNodeChild && !!token?.startsWith("utok_") && isHumanToken(cred.tokenId);
}

function taskStreamStatus(networkId: string | null, nodeId: string | null, alias: string | null, status: string | null, now: number, light = false) {
  if (!networkId || !nodeId || !alias) return null;
  const s = taskStreamTimes(alias, networkId, nodeId);
  if (!s) return null; // No evidence for legacy/polling clients or immediately after a Hub restart.
  if ("retryUntil" in s) {
    if (status === "offline" || now >= s.retryUntil) return null;
    return { down: "node" as const, validUntil: s.retryUntil, fields: undefined };
  }
  const until = !s.connected && s.disconnectedAt !== null && status !== "offline"
    ? s.disconnectedAt + DAEMON_RECONNECT_GRACE_MS : Infinity;
  return {
    down: now >= until ? "hub" as const : undefined,
    validUntil: until > now ? until : Infinity,
    fields: light ? undefined : {
      sse_connected: s.connected,
      last_sse_connected_at: new Date(s.connectedAt).toISOString(),
      last_sse_disconnected_at: s.disconnectedAt === null ? null : new Date(s.disconnectedAt).toISOString(),
    },
  };
}

const BroadcastSchema = z.object({
  message: z.string().min(1).max(10000),
  filter_server: z.string().max(200).optional(),
  filter_status: z.string().max(50).optional(),
});

// ── HTTP Server (Bun native) ────────────────────────
/**
 * 2026-10-31 —— **「设了空」与「没设」是两件事**。
 *
 *   `if (process.env.X)` 把两者都判假：于是 `COMMHUB_CORS_ORIGINS=`（运维想「一个都不许」）
 *   会悄悄回退到 localhost 默认值 —— 而那是**更松**的一侧。
 *   `'X' in process.env` 才区分得开。
 *
 * ⇒ 口径：未设 ⇒ 开发默认（localhost 两个端口）；设了但为空 ⇒ **空清单**（谁都不许）。
 *   这是「空必须落在更严的一侧」在本字段上的具体落点：
 *   这个字段的**最松值**不是空，而是 `*`；所以空不能被读成「用默认」。
 */
/**
 * 2026-10-31 —— **Origin 必须「解析后比较」，不能「字符串比较」**
 * （外部复核 ①：`https://host` 与 `https://host:443` 在字符串上不等，在 origin 上相等；
 *  若按字符串比，那一批用户全部被 CORS 挡掉，而他们的地址栏看起来完全正常）。
 *
 * `new URL(x).origin` 做的正是规范化：主机小写、**丢弃默认端口**、去掉尾斜杠与路径。
 * 非 http(s) 或解析失败的条目返回空串（= 丢弃）——
 * 因为「一条永远匹配不上的清单项」与「没有这一项」在行为上相同，
 * 而前者会让运维以为已经放行了。
 */
export function normalizeOrigin(raw: string): string {
  const s = raw.trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return u.origin;
  } catch {
    return "";
  }
}

export function parseCorsOrigins(raw: string | undefined): string[] {
  if (raw === undefined) return ["http://localhost:3000", "http://localhost:3001"];
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const norm = normalizeOrigin(part);
    if (norm && !out.includes(norm)) out.push(norm); // 空串 / 全逗号 / 非法 ⇒ 空清单（更严）
  }
  return out;
}

/**
 * 2026-10-31 —— **「解除武装」不等于「修好」**（外部复核：
 * 「『断掉』和『修好』都是正确的下一步，但它们解决的不是同一个问题」）。
 *
 * 现在非法条目会被**丢弃**（等于不放行）——那是解除武装：更安全，但**配置仍然是错的**，
 * 而且没有任何信号，运维只会看到「前端突然 CORS 不过」。
 * ⇒ 启动时直接拒绝：非法条目 = 配错了，别让它带着错的清单跑起来。
 * （生产未设置这个变量，走 localhost 默认，不受影响。）
 */
export function assertCorsOrigins(raw: string | undefined): void {
  if (raw === undefined) return;
  const bad: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (!normalizeOrigin(trimmed)) bad.push(trimmed);
  }
  if (bad.length) {
    throw new Error(
      `COMMHUB_CORS_ORIGINS 里有 ${bad.length} 个条目不是 http(s) origin：${bad.join(", ")}\n` +
      "  ⇒ 它们会被丢弃（等于不放行）。配错了就别起服务：改成 https://host[:port] 的形式再启动。",
    );
  }
}
const CORS_ORIGINS = (() => {
  const raw = "COMMHUB_CORS_ORIGINS" in process.env ? (process.env.COMMHUB_CORS_ORIGINS ?? "") : undefined;
  assertCorsOrigins(raw);
  return parseCorsOrigins(raw);
})();

let activeTunnelOriginGetter: () => string | null = () => null;

function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("Origin") || "";
  // CORS allowlist is driven entirely by COMMHUB_CORS_ORIGINS env (comma-separated).
  // Default (env unset) allows localhost dev origins only — see CORS_ORIGINS above.
  // No author-specific domains are hardcoded; production deployments must set
  // COMMHUB_CORS_ORIGINS explicitly. See docs/concepts/security.md "CORS 配置".
  // 比较的是**规范化后的 origin**，回写给浏览器的也是规范化后的值。
  // （回写原始字符串会让「带默认端口」的请求拿到一个与自身不符的 allow-origin。）
  const normalized = normalizeOrigin(origin);
  const tunnelOrigin = activeTunnelOriginGetter();
  const allowed = normalized && (CORS_ORIGINS.includes(normalized) || (tunnelOrigin !== null && normalized === tunnelOrigin)) ? normalized : "";
  return {
    "Access-Control-Allow-Origin": allowed,
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    // The web client negotiates task columns, revalidates cached reads and
    // opens its event stream with Cache-Control. Keep this list explicit.
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-ANet-Caller-Cloud, X-ANet-Storage-Route, X-ANet-Accept-Columns, If-None-Match, Cache-Control",
    "Access-Control-Max-Age": "86400",
  };
}

/**
 * 2026-10-31 —— `/health` 的**匿名投影白名单**。
 *
 * 🔴 为什么是白名单而不是「逐个字段加鉴权门」：
 *    原来的默认值是「加到 body 就自动匿名可见」，于是每加一个字段都要**记得**收进鉴权门。
 *    而今晚我加了四次字段，四次都没想到 —— 因为**默认值不要求你想**。
 *    ⇒ 改成：全量字段默认属于**鉴权投影**；匿名投影只给这里显式列出的键。
 *    ⇒ 于是「忘了想」的结果是**少给**，不是泄露。
 *
 * 判据：安全相关的默认值必须落在「少给」那一侧。
 *
 * 加新字段时的三问（缺第二问就等于没问）：
 *   ① 谁能读（匿名 / 鉴权 / 内部）
 *   ② 知道它之后，读者能做什么以前做不到的事
 *   ③ 默认投哪一档（答案是「鉴权」，除非在这里显式加一行）
 */
export const PUBLIC_HEALTH_KEYS: ReadonlySet<string> = new Set([
  // 存活/版本：外部 watchdog 与运维只靠这些判断「活没活」
  "ok", "status", "status_reasons", "version", "version_source", "version_role", "api_version", "transport", "uptime", "startedAt",
  // 规模与健康度聚合（不含拓扑明细）
  "sessions_count", "sse_connections", "mcp_inflight", "mcp_inflight_peak",
  // #3271 —— 「到死没被取走」的**总数**（聚合，不含 by_node：节点名是拓扑）。
  // 配 counters_since 一起读：只有总数时，「进程刚重启」与「一次都没发生」同值。
  "task_expiries_never_consumed_total", "counters_since",
  // 同一个理由：拒绝次数的**总数**是规模读数；by_reason 的明细留在鉴权投影。
  "task_rejections_total",
  // 事件循环停顿是**一个对象**（event_loop: {max_gap_ms, recent_stalls,…}），
  // 不是我原先以为的三个顶层键 —— 死条目测试当场抓到了这一点。
  "event_loop",
  // 访问模式与安全档位（不含任何凭据/路径）
  "auth", "security", "tmux", "v3_auth", "multi_network",
  // 授权类型只需要「是什么」，不需要行内容
  "license", "license_state",
  // 容量与能力位（dashboard 上传代理要在开流前读）
  "limits", "capabilities",
  // 探针回显：只有带 X-Probe-Nonce 时才出现，本身不含敏感信息
  "probe_nonce", "served_at",
  // 值得匿名披露的「有没有」，不是「是什么」
  "build_identified",
]);

/**
 * 2026-10-31 —— **三分类必须是字段上的标签，不是一张文档里的表。**
 *
 * 原来「凭证类要慎给」只写在注释里 ⇒ 下一个人加 requestId 时，他看到的是「一个无害的字符串」。
 * ⇒ 现在每个字段**必填**一档，且匿名暴露的合法性由这一档决定：
 *
 *   landmark   告诉你「精确在哪」（进程身份 / 提交 / 启动时刻 / 自报与内核是否打架）
 *              ⇒ 一律不进匿名响应
 *   gauge      聚合量或粗标签（计数、档位、能力位）
 *              ⇒ **可以**匿名，但必须写清聚合到什么粒度
 *   credential 用途是「与内部对上账」的值
 *              ⇒ 不进匿名响应，**除非**它是请求方自己带来的（caller_supplied）
 *                 因为那时它不构成「读者本来拿不到的信息」
 *
 * 🔴 判据（来自复核）：
 *    · 凭证类的判据不是「可不可预测」，而是「拿到它与内部对上账能做什么」——
 *      随机 uuid 的 trace id 也一样可关联 ⇒ 随机性解决伪造，解决不了关联。
 *    · **一个分类只有在它成为字段上的必填标签时才可检查**；写在文档里的分类，只是写给愿意读的人。
 */
export type HealthFieldClass = "landmark" | "gauge" | "credential";

/**
 * 2026-10-31 —— gauge 的**粒度词表改成封闭枚举**，而且必须区分
 * **电平（level）** 与 **累积（cumulative）**。
 *
 * 起因：一次复核里同一个文件四行四种语义，而其中一行（`under_oom`）是**电平**，
 * 被当成计数器用 ⇒「用它判断有没有 OOM 过」恒为否 —— 一个结构上必然为否的读数。
 *
 * ⇒ 一个电平不能算速率；一个累积不能算「现在怎么样」。
 *   两者在 JSON 里都是数字，**只有字段名或元数据能把它们分开**。
 */
export type HealthGranularity =
  | "level"       // 读的那一刻的值（会上下波动）
  | "cumulative"  // 自某个起点累计（只增；起点必须另有字段）
  | "instant"     // 某个时刻戳
  | "label"       // 枚举/字符串（描述性：可以为常量）
  | "boolean"
  /**
   * 2026-10-31 —— **verdict：一个关于对错的判定**。
   *
   * 与 label 的差别只有一条，但它是致命的：
   *   label   是描述（"streamable-http"），为常量无害 —— 它回答「这是什么」
   *   verdict 是判定（"ok"/"degraded"），若另一支不可观测，它就不是判定而是装饰
   *
   * 起因：一次复核提出给 /health 加 `ptyWsAttached`，而 attach 在 listen 回调里
   * **无条件**执行 ⇒ true 恒成立、false 不可观测 ⇒ 这个字段永远只有一个读数。
   * ⇒ 判据：一个判定的另一支若在当前部署形态下不可达，这个字段就没有判别力。
   *   verdict 档必须写 `verdict_other_branch`（怎么让它响），写不出即为缺口。
   */
  | "verdict";

export interface HealthFieldMeta {
  class: HealthFieldClass;
  /**
   * granularity: "verdict" 必填 —— **另一支怎么才能读到**。
   * 写不出「怎么让它响」就说明这个判定只会有一种取值。
   */
  verdict_other_branch?: string;
  /**
   * 2026-10-31 —— **仲裁字段**（外部复核那条「每个问题一个权威字段 + 一个仲裁字段」）。
   *
   * 一个 verdict 只说结论，不解释结论怎么来的；当它被判错时，读者需要第二个字段去仲裁。
   * 例如 `status` 被读成 "ok"，到底是「真的没问题」还是「检查没跑」—— 只有 `status_reasons` 能回答。
   * ⇒ verdict 类字段必须声明仲裁字段；测试断言它真的在载荷里（存在即可，可为 null）。
   */
  arbiter?: string;
  /**
   * 2026-10-31 —— **身份三分类**（外部复核那条：产物属性 / 调用属性 / 声明）。
   *
   *   artifact     换调用方式不变（例：产物里注入的 commit）⇒ 它是「运行的是什么」的权威
   *   call         换 cwd / 命令行就变（例：运行时读 RELEASE_COMMIT）⇒ 它描述「怎么被启动的」
   *   declaration  写它的人影响不了它在跑什么（例：version）⇒ 它是标签，不是事实
   * ⇒ 三类混在一起且不标注，就是「六个身份」的根。
   * 每个问题**恰好一个** artifact 类权威；若存在 call 类覆盖，必须能被看出来（root_kind）。
   */
  identity_class?: "artifact" | "call" | "declaration";
  /**
   * 单向字段必填 —— 另一支**在任何部署里都不会出现**的原因。
   * 与 verdict_other_branch 是同一件事的两面：
   *   前者答「我没有实现那一支」，后者答「我实现了，但你要怎样才看得到」。
   */
  constant_by_design?: string;
  /** gauge 必填：粒度（封闭枚举，见 HealthGranularity） */
  granularity?: HealthGranularity;
  /** credential 专用：该值由请求方带来（回显），因此不构成额外泄露 */
  caller_supplied?: true;
  /**
   * 2026-10-31 —— credential 类的**可对账性**，把「读法之争」变成取值。
   *
   *   echo_only        值由请求方带来，服务端只是回显 ⇒ 不构成读者本来拿不到的信息
   *   server_generated 由我们生成/持有 ⇒ 拿到它就能与内部对上账 ⇒ **永不可匿名**
   *
   * 原来的做法是在注释里写「若按最严读法……」——那是把决定权交给读法。
   * 现在两种读法都是字段的取值，谁要严就断言 joinability !== "echo_only" 不许进匿名。
   */
  joinability?: "echo_only" | "server_generated";
  /**
   * 2026-10-31 —— 是不是**启动快照**（启动时刻定值、之后不再变）。
   *
   * 这一类字段有一个单向盲区：它们只会**漏报**，不会误报——
   *   读初始快照的判据把「后来才有的」读成「从来没有」，
   *   而结果与「真的没有」在读数上完全一致。
   * ⇒ 所以分类必须写出**谁不算**：`served_at` 长得一模一样，而它的全部价值在于会变。
   *   只写「什么算」的分类，对形似字段没有抵抗力。
   */
  frozen_at_boot?: true;
  /**
   * 2026-10-31 —— **分类必须带窗口**（外部复核 (e)：「六分类不决定『变不变』，
   * 还缺『窗口』这一参数；`startedAt` 属 instance 却会在 failover 时变，
   * 处理应分三态 pinned / excluded / allowed，而不是混进白名单」）。
   *
   * 「这个字段是常量」不是一句可以单独成立的话——它总得回答「在多长的时间里」。
   * 本仓的取值：
   *   request —— 同一次请求内不变（例如聚合出来的标签）
   *   process —— 同一个进程内不变（startedAt / pid / boot_id / git_commit）；
   *              **跨进程会变**（重启 / failover / 换制品），所以它不能用来做实例身份
   *   deploy  —— 跨进程也不变（例如 version_source 的取值域）
   * ⇒ 一个分类不写窗口，就无法被证伪：读一次相同与读一年相同，在断言上同形。
   */
  stable_within?: "request" | "process" | "deploy";
  /**
   * 2026-10-31 —— **凡是差值字段，必须同时给出两个端点的原始值**
   * （外部复核：「任何 `a − b` 都会把『两字段一源』变成不可见；
   *   读者至少能看出可能同源，只剩一个数时他无法质疑两个端点」）。
   * ⇒ 派生字段在这里点名它的端点（必须是同一载荷里真实存在的键），
   *   非派生字段不写。断言由 health-redaction 的「差值字段两端点」那条守。
   */
  derived_from?: readonly string[];
  /** 为什么把它放这一档（只在有争议的字段上写） */
  why?: string;
}

/**
 * provider-selection 的**取值域生产者**（daemon status → 对外 state）。
 *
 * 提到模块作用域并导出，是为了让「服务端可产出的集合」与「客户端 TS union」
 * 能被同一条跨源断言直接比较 —— 两份手写清单今天相等，不足以证明它们受同一个约束。
 */
export const SELECTION_STATE_BY_STATUS: Record<string, "pending" | "applied" | "failed"> = {
  pending: "pending",
  succeeded: "applied",   // daemon 侧成功的实际取值（不是 "applied"）
  failed: "failed",
  expired: "failed",      // 过期＝没生效；对使用者与失败同一档
};

/**
 * 2026-10-31 —— `status` 与 `status_reasons` **是同一个位的两种说法**（外部复核：
 * 「三字段一致时零证据」）。既然它们由构造保证一致，那么「status=='ok' ⟺ reasons 为空」
 * 这条断言**恒真**，它保护不了任何东西。
 * ⇒ 把映射抽成一个纯函数，测试改为断言**映射本身**（给一个理由就必须 degraded），
 *   这样「有人把映射改成忽略 reasons」会红，而「两者一致」这种同义反复不会写成测试。
 */
export function statusFromReasons(reasons: readonly string[]): "ok" | "degraded" {
  return reasons.length === 0 ? "ok" : "degraded";
}

/**
 * 2026-11-01 —— `status_reasons` 的**值域**，与它的生产者逐个对应。
 *
 * 为什么要有这一格：`status_reasons` 是「`status: ok` 到底是没问题、还是检查没跑」的唯一读数。
 * 它的值域若比生产者少 ⇒ 两个成因被合并成一个字（读的人分不出该修哪），
 * 多 ⇒ 有原因却没有任何代码会产生它（死值，读者会为它设计一条不存在的修法）。
 *
 * 🔴 push 点**保留字面量**而不是引用这个常量：抽取判据要看的是「哪一行推了什么」，
 *    改成 `push(STATUS_REASONS[0])` 之后，那条检查就只能看见下标，看不见成因。
 *    ⇒ 这份常量是**断言的靶子**，不是运行时唯一入口。
 *    两者的关系由 health-status-reasons.test.ts 断言（集合相等 + 生产者数 == 值数）。
 */
export const STATUS_REASONS = ["db_unreadable", "license_unreadable", "secret_grants_schema_degraded", "vault_schema_degraded"] as const;

export const HEALTH_FIELD_META: Readonly<Record<string, HealthFieldMeta>> = {
  // ── gauge：聚合 / 粗标签 ─────────────────────────────────────────────
  ok: {
    class: "gauge",
    granularity: "boolean",
    constant_by_design: "200 是 watchdog 契约下的承诺 ⇒ 这一支只有 true；非 200 时读者根本拿不到这个字段（另一支在传输层，不在载荷里）",
  },
  version: {
    class: "gauge",
    granularity: "label",
    why: "粗粒度版本号；精确字节身份由 git_commit 承担，而它不匿名",
    identity_class: "declaration",
  },
  version_source: {
    class: "gauge",
    granularity: "label",
    why: "同一字段的**仲裁位**：说明 version 是 env 注入（standalone 二进制）还是磁盘 package.json；不暴露路径或提交",
  },
  version_role: {
    class: "gauge",
    granularity: "label",
    why: "把「version 是部署标签不是指纹」写进载荷 —— 读者不会去查它数的是什么",
    constant_by_design: "本字段是那句话本身；另一支（version 当指纹）是错误用法，不是另一个取值",
  },
  api_version: { class: "gauge", granularity: "label", constant_by_design: "本进程只实现 v3；若将来并存两代，这里才会出现第二个取值" },
  transport: { class: "gauge", granularity: "label", constant_by_design: "本进程只实现 streamable-http（另一支 SSE-only 是历史形态，已不接受配置）" },
  uptime: {
    class: "gauge",
    granularity: "cumulative",
    // 2026-10-31 —— uptime 是**单调时钟的读数**，不是 `now − startedAt`（后者同源、无判别力）。
    // 所以它不写 derived_from；这条区别正是「差值字段必须给端点」的反面例子：
    // 一个**不是**差值的字段，不该被要求给端点 —— 否则那条规则会变成填表。
    // （对照：epoch_delta_ms / clk_tck_delta 是真差值，它们都有两个端点。）
    // 2026-10-31 —— 这一格是**同一 body 里的第二个时钟源**（外部复核：
    // 「time ← CLOCK_REALTIME（可被 NTP 拉、可冻结）；uptime ← CLOCK_MONOTONIC（只走不跳）」）。
    // ⇒ 「served_at 不动而 uptime 在走」= 冻结的是墙钟，不是进程：**单次读数、零外部依赖、有方向**。
    // 前提必须成立：uptime 来自 process.uptime()（单调），**不是** Date.now()-startedAt（同源就没判别力）。
    why: "进程已运行秒数（process.uptime()，单调时钟）。与 served_at/startedAt 不同源：墙钟被 NTP 冻结时它仍在走 ⇒ 可判「是钟停了还是进程停了」",
  },
  startedAt: { frozen_at_boot: true, stable_within: "process", class: "gauge", granularity: "instant", why: "窗口起点；去掉它，event_loop 里的 stall 计数就没有分母时刻戳" },
  sessions_count: { class: "gauge", granularity: "level" },
  sse_connections: { class: "gauge", granularity: "level" },
  mcp_inflight: { class: "gauge", granularity: "level" },
  // 2026-11-23 —— McpServer 复用池读数（pooled/created/reused/evicted/max/enabled）。
  // 只给运维看命中率；不进匿名白名单。
  mcp_server_pool: { class: "gauge", granularity: "level" },
  mcp_inflight_peak: { class: "gauge", granularity: "cumulative" },
  event_loop: { class: "gauge", granularity: "cumulative" },
  // #3271 —— 聚合计数：规模/强度，不含拓扑（by_node 留在鉴权投影里）。
  task_expiries_never_consumed_total: { class: "gauge", granularity: "cumulative" },
  task_rejections_total: { class: "gauge", granularity: "cumulative" },
  counters_since: { class: "gauge", granularity: "label" },
  auth: { class: "gauge", granularity: "label" },
  security: { class: "gauge", granularity: "label" },
  tmux: { class: "gauge", granularity: "label" },
  v3_auth: { class: "gauge", granularity: "label", constant_by_design: "编译期能力，没有开关；false 只可能出现在老版本服务端上 —— 要读它请读 version" },
  multi_network: { class: "gauge", granularity: "label", constant_by_design: "同上：多网络是数据模型能力，不是运行时开关 ⇒ 单网络部署里它也是 true" },
  license: { class: "gauge", granularity: "label" },
  license_state: {
    class: "gauge",
    granularity: "verdict",
    arbiter: "license",
    verdict_other_branch: "absent：删掉 license 行；unknown：让查询抛错（表被锁/被改名）—— 两者形状不同，这正是它存在的理由",
  },
  limits: { class: "gauge", granularity: "label" },
  capabilities: { class: "gauge", granularity: "label" },
  // ⚠️ 例外：**形似启动快照，但会变** —— 它的全部价值在于变，标成快照会毁掉它。
  served_at: {
    class: "gauge",
    granularity: "instant",
    // 2026-10-31 —— granularity=instant 的字段必须写出**反事实**（外部复核 (c)：
    // 「判法应改为对『这个值变了，世界上什么变了』做反事实询问」）：
    // 它变的不是世界，是**这一次读取的时刻**；所以它只能当窗口端点，不能当「新鲜度」。
    why: "这一次读取的服务端时刻：变了不代表 Hub 状态变化，只代表又问了一次；用作窗口右端，不证明新鲜",
  },
  build_identified: {
    class: "gauge",
    granularity: "verdict",
    arbiter: "build_identity_note",
    why: "只说「有没有构建标识」，不说「是什么」",
    verdict_other_branch: "false：从 npm 包（非 git 工作树）启动，包内没有 .git ⇒ 拿不到 commit ⇒ 这是最常见的生产形态，不是异常",
  },
  alert_baselines: { class: "gauge", granularity: "cumulative" },
  broadcast: { class: "gauge", granularity: "level" },
  host_disk: { class: "gauge", granularity: "level" },
  counters: { class: "gauge", granularity: "cumulative", why: "按 status:code 分桶、封顶 64；聚合量，但当前只给鉴权读者" },
  epoch_agreement: {
    class: "gauge",
    granularity: "verdict",
    arbiter: "epoch_delta_ms",
    why: "内核与自报是否一致；是「一致/不一致」这个结论，不是具体时刻",
    verdict_other_branch: "disagree：宿主时钟被改过（NTP 大步进 / 手工 date / 虚拟机恢复快照）⇒ 差值超出误差界；unknown：/proc 不可读",
  },
  epoch_delta_ms: {
    class: "gauge", granularity: "level",
    derived_from: ["kernel_started_at", "startedAt"],
    why: "内核口径时刻 − 进程口径时刻；两个端点都在同一载荷里，读者才能自己算一遍",
  },
  clk_tck_assumed: { class: "gauge", granularity: "label" },
  clk_tck_estimate: {
    class: "gauge",
    granularity: "level",
    why: "**未应用阈值**的原始估计；有它才能分辨「守卫被挂起打回」与「估计器本身有偏置」",
  },
  host_uptime_s: {
    class: "gauge",
    granularity: "cumulative",
    why: "**机器**已开机秒数（与进程 uptime 是两个量）；守卫的可检出下限以它为基准，没有它这个阈值不可验",
  },
  clk_tck_assumed_reason: {
    class: "gauge",
    granularity: "verdict",
    arbiter: "clk_tck_estimate",
    why: "退回 assumed 的原因；三支挤在同一个值里时，「设备不支持」与「真的挂起过」同形",
    verdict_other_branch: "rel_error_above_1pct：宿主挂起（uptime 涨、jiffies 不涨）超过 1% —— 本机实测已出现",
  },
  clk_tck_delta: {
    class: "gauge", granularity: "level",
    derived_from: ["clk_tck_estimate", "clk_tck_assumed"],
    why: "derived − 100；confirmed 也要报差多少",
  },
  kernel_started_at_error_ms: {
    class: "gauge",
    granularity: "level",
    why: "启动时刻误差界，**含地板**（btime 整秒 ±500ms + jiffies 10ms）；地板不会因为尺子变准而消失",
  },
  clk_tck_guard_min_suspend_s: {
    class: "gauge",
    granularity: "level",
    why: "1% 相对偏差 = 多长的挂起 ⇒ 这是这个守卫**抓得住的最小异常**（134 天的机器约 32 小时）",
  },
  suspend_total_s: {
    class: "gauge",
    granularity: "cumulative",
    why: "推导的前提（累计挂起）；有了它 derived 带前提，没有它前提在读数之外",
  },
  clk_tck_source: {
    class: "gauge",
    granularity: "verdict",
    arbiter: "clk_tck_delta",
    why: "assumed/derived/confirmed —— 一个叫 assumed 的字段必须有一条「它是否成立」的判定",
    verdict_other_branch: "derived/assumed：非 x86 宿主（USER_HZ≠100）、/proc 不可读、或容器里 auxv 被剥 ⇒ 三档都在真实部署里出现过",
  },

  // ── landmark：精确位置/身份 ──────────────────────────────────────────
  git_commit: {
    frozen_at_boot: true, stable_within: "deploy",
    class: "landmark",
    why: "精确告诉外部这是哪一版代码（本仓公开）⇒ 等于指路到已知问题清单",
    identity_class: "artifact",
  },
  git_dirty: { class: "landmark" },
  status: {
    class: "gauge",
    granularity: "verdict",
    arbiter: "status_reasons",
    verdict_other_branch: "degraded：让 DB 读不到（chmod/移走 db 文件）或让 license 查询失败 ⇒ status_reasons 同时非空",
  },
  status_reasons: { class: "gauge", granularity: "level" },
  git_identity_root: {
    class: "landmark",
    identity_class: "call",
    why: "commit 是从**模块目录**（制品所在处）读的，还是退回 **cwd** 读的；后者会把启动目录里另一个仓库的身份报成本包的身份",
  },
  build_identity_note: {
    class: "landmark",
    why: "解释 git_commit 为什么为空；没有它，「没有」与「读不到」同形",
  },
  // 逐会话明细 = 拓扑 ⇒ 只需「有几个」，不需要「哪几个」（与 #473 的审计同一条）
  sse_sessions: { class: "landmark", why: "按键列出连接 = 网络 id + 别名，正是 #473 那个泄露面" },
  pid: { frozen_at_boot: true, stable_within: "process", class: "landmark" },
  boot_id: { frozen_at_boot: true, stable_within: "process", class: "landmark" },
  proc_start_ticks: { frozen_at_boot: true, stable_within: "process", class: "landmark" },
  kernel_started_at: { frozen_at_boot: true, stable_within: "process", class: "landmark", why: "内核口径的精确启动时刻 ⇒ 可与外部日志对账" },
  kernel_started_at_note: { class: "landmark" },

  // ── credential ─────────────────────────────────────────────────────
  probe_nonce: {
    class: "credential",
    caller_supplied: true,
    joinability: "echo_only",
    why: "用途是「证明这一次」，且值由请求方自带 ⇒ 不构成读者本来拿不到的信息",
  },
};

/**
 * 匿名可见的充要条件（可执行）：
 *   gauge，或 credential 且 caller_supplied。
 * ⇒ landmark 永不匿名；我们**生成**的 credential 永不匿名。
 */
export function mayBePublic(meta: HealthFieldMeta | undefined): boolean {
  if (!meta) return false;
  if (meta.class === "gauge") return true;
  // credential 只有「回显」这一种可匿名；服务端生成的一律不可 —— 与 caller_supplied 同向，互为冗余。
  return meta.class === "credential"
    && meta.caller_supplied === true
    && meta.joinability === "echo_only";
}

/** 匿名投影：只保留白名单里的键。逐键复制，绝不返回原对象的引用。 */
export function projectPublicHealth(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(body)) {
    if (PUBLIC_HEALTH_KEYS.has(key)) out[key] = body[key];
  }
  return out;
}

/**
 * 2026-10-31 —— `/health` 的「这一次」回显位。
 *
 * 读 `X-Probe-Nonce`，只接受 1–64 个 `[A-Za-z0-9._-]`。
 * 非法/超长一律**当作没带**（不裁剪、不转义、不回显）：
 * 半接受会造出一个「看起来回显了、其实被改过」的值，比不回显更糟。
 *
 * 为什么用请求方给的值而不是自己生成：我们要证的是
 * 「这个响应是收到**这个**请求之后生成的」，
 * 所以 nonce 必须由调用方在**发请求之前**定下来，否则它只能证明「有个服务在答」。
 */
function probeNonceOf(req: Request): string | null {
  const raw = req.headers.get("X-Probe-Nonce");
  if (!raw) return null;
  return /^[A-Za-z0-9._-]{1,64}$/.test(raw) ? raw : null;
}

/**
 * 2026-10-31 —— 让「结论的站位」可验。
 *
 * 今晚反复踩到同一件事：一句话写着 `prod@18445bf4`，而线上其实跑 e230677f。
 * **标签可以随手写；要让标签可验，就得有一个由系统自己产生、外部可读的值。**
 * 这个字段就是那个值：`/health` 由进程自己报出它所在源码树的 commit。
 *
 * 🔴 取不到就是 **null**，绝不回退成 version 或任何“看起来像值”的东西 ——
 *    一个未验的断言标了“未验”仍然有用；标成事实会污染整张表。
 *    npm 安装形态没有 .git ⇒ 恒为 null，这是**设计**，不是缺陷。
 *
 * 只在启动时算一次（boot_* 语义）：git commit 不可能在进程生命周期内变化，
 * 所以它满足「变更周期 ⊇ 进程生命周期」，可以绑进程边界。
 */
function detectBootGitIdentity(): {
  commit: string | null;
  /** 只有 commit 非空时才有意义；commit 为空时必须是 null（**不是 false**）。 */
  dirty: boolean | null;
  /** commit 为空时说明**为什么**空 —— 没有它，「没有」与「读不到」同形。 */
  /**
   * 2026-10-31 —— #3177：`build_info_invalid` 与 `not_a_git_checkout` 必须分开。
   * 前者是**缺陷**（注入写坏了），后者是**部署形态的正常状态**（npm 包里没有 .git）。
   * 合成一个 reason，就等于把「写坏了」读成「本来就没有」。
   */
  reason: "not_a_git_checkout" | "git_unavailable" | "unexpected_rev_parse_output" | "build_info_invalid" | null;
  /**
   * 2026-10-31 —— **这个 commit 是从哪个根读出来的**（外部复核那条：
   * 「release 读的是 cwd 而不是可执行文件目录 ⇒ 它标识部署动作，不标识运行内容」）。
   *
   * 我们优先用模块目录（= 制品所在处），只在拿不到时退回 cwd。
   * 但**没有字段说明用了哪个**时，「读到的是制品身份」与「读到的是启动目录里某个别的仓库」
   * 在载荷上完全同形 —— 后者会把一台跑着旧包的机器报成新提交。
   * ⇒ 加一格 root_kind 作仲裁；cwd 那一支必须能被看出来。
   */
  root_kind: "module_dir" | "cwd" | "build_info";
} {
  const moduleDir = (import.meta as { dir?: string }).dir;
  const start = moduleDir ?? process.cwd();
  const rootKind: "module_dir" | "cwd" = moduleDir ? "module_dir" : "cwd";
  // 2026-10-31 —— #3177：**先读构建期注入**，再退回运行期 git。
  // 生产是 `npm install` 出来的 runtime（没有 .git），运行期这条路在那里根本不存在 ⇒
  // 只能由构建时写下 commit/dirty/built_at。读到了就以它为准（它是**制品的一部分**，
  // 比「启动目录恰好是个 git 仓库」更能代表跑的是什么字节）。
  // 包内布局是 `bin/commhub.ts` + `build-info.json` 在包根 ⇒ 两处都看。
  const candidates = [start, dirname(start)];
  let buildInfoInvalid = false;
  for (const c of candidates) {
    const read = readBuildInfo(c);
    if (read.kind === "present") {
      return { commit: read.info.commit, dirty: read.info.dirty, reason: null, root_kind: "build_info" };
    }
    if (read.kind === "invalid") buildInfoInvalid = true;
  }
  let dir = start;
  for (let i = 0; i < 6; i += 1) {
    if (existsSync(join(dir, ".git"))) {
      try {
        const out = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], {
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 1500,
        }).toString().trim();
        if (!/^[0-9a-f]{40}$/.test(out)) {
          return { commit: null, dirty: null, reason: "unexpected_rev_parse_output", root_kind: rootKind };
        }
        // 2026-10-31 —— dirty 位不能省：commit sha 单独一个字段，
        // 无法区分「干净树构建」与「脏树构建」，于是 vantage 依然可能把一个
        // 非提交的值当成提交。dirty 一旦为 true，这个读数只能写 prod@自称。
        let dirty = false;
        try {
          const st = execFileSync("git", ["-C", dir, "status", "--porcelain"], {
            stdio: ["ignore", "pipe", "ignore"],
            timeout: 1500,
          }).toString();
          dirty = st.trim().length > 0;
        } catch {
          dirty = true;   // 读不到状态 ⇒ 保守认定为脏（不许把“不知道”当干净）
        }
        return { commit: out, dirty, reason: null, root_kind: rootKind };
      } catch {
        return { commit: null, dirty: null, reason: "git_unavailable", root_kind: rootKind };
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return {
    commit: null,
    dirty: null,
    // 注入文件在但写坏了 ⇒ 这是缺陷，不能与「部署形态没有 .git」同形
    reason: buildInfoInvalid ? "build_info_invalid" : "not_a_git_checkout",
    root_kind: rootKind,
  };
}

const BOOT_GIT = detectBootGitIdentity();

/**
 * 2026-10-31 —— 内核口径的「本进程何时开始」。
 *
 * `startedAt` 是**自报**的（`Date.now() - uptime`），可被伪造、也可被同一进程复用。
 * 内核侧有两条独立信息：`/proc/stat` 的 `btime`（开机时刻）与 `/proc/self/stat` 第 22 字段
 * （开机后的 clock ticks）。→ 启动时刻 = btime + ticks/CLK_TCK。
 *
 * 🔴 2026-10-31 修订（原设计是反的）：原来「换算值与 startedAt 差 >10s ⇒ 不发布」，
 *    等于让**自报字段否决内核读数** —— 而 startedAt 恰恰是可被伪造/可被替换的那一侧。
 *    今晚刚立的规则是：判据用内核三元组（boot_id, pid, proc_start_ticks），
 *    自报值只用于**展示/对账**，两者不一致是一条**独立告警**，不是「变 null」。
 *
 *    ⇒ 现在的分法：
 *       · 判据：boot_id / pid / proc_start_ticks  —— 无条件发布，不含单位假设（不需要 CLK_TCK）
 *       · 展示：kernel_started_at —— 只要 btime+ticks 可得就发布，但**永远带 agreement 标记**
 *       · 不一致：epoch_agreement=disagree + epoch_delta_ms ⇒ 单独可读，不被折成 unknown
 *       · 换算依赖 CLK_TCK=100 这个假设 ⇒ 显式给 clk_tck_assumed，读者可自行折算
 *    10s 只用来**分类** agreement，不再是发布的闸门。
 */
/** 换算 ticks 时假设的 CLK_TCK：假设本身要**显式**出现在读数里，而不是藏在代码里。 */
const CLK_TCK_ASSUMED = 100;

/**
 * 2026-10-31 —— 一个叫 assumed 的字段，必须有一条「它是否成立」的判定。
 *
 * 否则它只是一个被记录下来的数：换内核（USER_HZ 不是 100 的架构）之后它会**静默变错**，
 * 而字段名里的 "assumed" 没有任何东西去校它。
 *
 * 推导方式（不依赖 sysconf，Node 没暴露）：
 *   /proc/stat 里所有 cpu 行之和 = 自启动以来的总 jiffies
 *   CLK_TCK ≈ 总 jiffies / (uptime 秒 × CPU 数)
 * ⇒ 与 assumed 相等 ⇒ source="confirmed"；不等 ⇒ 用推导值，source="derived"；
 *   两者都拿不到 ⇒ 退回 assumed，source="assumed"。
 */
function clkTck(): {
  value: number;
  source: "confirmed" | "derived" | "assumed";
  /** derived − 100；只在算得出推导值时非 null（**这是「差多少」，不是「等不等」**）。 */
  delta?: number | null;
  /**
   * 2026-10-31 —— **未应用任何阈值**的原始估计（tick/s，两位小数）。
   *
   * 为什么要它：本机实测 estimate=99.35、而 suspend_total_s=0 ⇒
   * 「守卫被 1% 阈值打回 assumed」这件事**不是挂起造成的，是估计器本身的偏置**。
   * 没有这一格时，那句话说不出来 —— 只能看到 assumed，看不到为什么。
   */
  estimate?: number | null;
  /** 该差值隐含的启动时刻误差（毫秒）；**含地板**，见下。 */
  errorMs?: number | null;
  /** 1% 相对偏差对应多长的挂起（秒）—— 这就是这个守卫**抓得住的最小异常**。 */
  guardMinSuspendS?: number | null;
  /**
   * 2026-10-31 —— 退回 assumed 的**原因**。
   * 原来三支（读不到 / 算出来不可能 / 偏差过大）都返回同一个 `{value:100, source:"assumed"}`，
   * 于是「设备不支持」与「这台机器真的挂起了 32 分钟」在读数上完全一样。
   */
  assumedReason?: "stat_unreadable" | "derived_out_of_range" | "rel_error_above_1pct";
} {
  try {
    const fs = require("node:fs") as typeof import("node:fs");
    const os = require("node:os") as typeof import("node:os");
    let jiffies = 0;
    // 2026-10-31 —— **这里曾经是 Python 的 splitlines()**：JS 没有这个方法 ⇒ TypeError ⇒
    // 被本函数的 catch 吞掉 ⇒ 永远 return { value: 100, source: "assumed" }。
    // ⇒ 整条推导是死代码：clk_tck_delta / kernel_started_at_error_ms 恒为 null，
    //   而「恒为 null」在报告里与「这台机器刚好是 100」同形。
    //   外部复核指出的两件事（误差界没地板、1% 守卫抓不到一小时挂起）都作用在这条死路径上。
    // ⇒ 现在改成 split，并在 catch 里带上原因，不再把「算不出」与「刚好等于 100」压成同一个值。
    for (const line of fs.readFileSync("/proc/stat", "utf8").split(/\r?\n/)) {
      // ⚠️ `cpu\d*` 会**同时**匹配聚合行 `cpu` 与每核行 `cpu0..cpuN` ⇒ 全部计两遍，
      //    除以 cpus 只除一次 ⇒ 推导值翻倍（本机实测 199 而非 100）⇒ delta=99 ⇒ 被 1% 阈值打成 assumed。
      // ⇒ 只数每核行（`cpu\d+`）；聚合行等于各核之和，再数一次就是重复计。
      if (!/^cpu\d+\s/.test(line)) continue;
      const parts = line.trim().split(/\s+/).slice(1).map(Number);
      if (parts.every((n) => Number.isFinite(n))) jiffies += parts.reduce((a, b) => a + b, 0);
    }
    const uptime = os.uptime();
    const cpus = Math.max(1, os.cpus().length);
    if (!Number.isFinite(jiffies) || jiffies <= 0 || !Number.isFinite(uptime) || uptime <= 0) {
      return { value: CLK_TCK_ASSUMED, source: "assumed", assumedReason: "stat_unreadable" };
    }
    const derived = Math.round(jiffies / (uptime * cpus));
    if (!Number.isFinite(derived) || derived < 1 || derived > 100_000) {
      return { value: CLK_TCK_ASSUMED, source: "assumed", assumedReason: "derived_out_of_range" };
    }
    // 2026-10-31 —— 「相等」在浮点比较里需要容差，而容差是新的魔数。
    // ⇒ 不做二选一，而是**报差值 + 误差界**：
    //    delta = derived − 100（以 tick/s 为单位）；它隐含的启动时刻误差 ≈ uptime × |delta| / value。
    //    差值大到不可能是舍入（>1%）⇒ 假设已坏（典型成因：机器挂起过 —— jiffies 不涨而 uptime 涨）
    //    ⇒ 退回 assumed，并把原因写进偏差值里，而不是继续报 derived。
    const estimate = Math.round((jiffies / (uptime * cpus)) * 100) / 100;
    const delta = derived - CLK_TCK_ASSUMED;
    const relErr = Math.abs(delta) / Math.max(1, derived);
    // 这两项**无论退不退回都要发布**：它们是「尺子的分辨率」与「守卫的检出下限」，
    // 退回 assumed 只说明「我不信这个值」，不说明这两件事没发生。
    const RULER_FLOOR_MS = 500 + 10;
    const errorMs = RULER_FLOOR_MS + Math.round((uptime * Math.abs(delta) / Math.max(1, derived)) * 1000);
    const guardMinSuspendS = Math.round(0.01 * uptime);
    if (relErr > 0.01) {
      return {
        value: CLK_TCK_ASSUMED, source: "assumed", assumedReason: "rel_error_above_1pct",
        delta, errorMs, guardMinSuspendS, estimate,
      };
    }
    // 2026-10-31 —— 误差界必须有**地板**。
    //   uptime×|delta|/value 只覆盖「尺子自己的舍入」，delta=0 时它报 0；
    //   而 btime 是**整秒**（±500ms）、/proc/stat 的 jiffies 是 10ms 量化。
    //   ⇒ 这两项不会因为尺子变准而消失 ⇒ 误差界的最小值是「尺子之外的误差之和」，不是 0。
    //   （外部复核原话：一个误差界在「尺子最准」时报 0，说明它只覆盖了尺子的误差。）
    return {
      value: derived,
      source: Math.abs(delta) < 0.5 ? "confirmed" : "derived",
      delta,
      errorMs,
      estimate,
      // 2026-10-31 —— 阈值决定了它抓得住多大的异常：relErr ≈ 挂起时长 / uptime ⇒ 1% ⇒ 挂起 ≥ 1% uptime。
      //   134 天的机器 ⇒ ≈ 32 小时才触发 ⇒ 一小时的挂起读成「没有挂起」（derived 与 confirmed 只差一个容差）。
      //   ⇒ 把这个量级印出来，读者才知道自己手里的 derived 意味着「没发生」还是「太小没看见」。
      guardMinSuspendS,
    };
  } catch {
    return { value: CLK_TCK_ASSUMED, source: "assumed", assumedReason: "stat_unreadable" };
  }
}

const CLK_TCK = clkTck();
const CLK_TCK_DELTA = CLK_TCK.delta ?? null;
const CLK_TCK_ERROR_MS = CLK_TCK.errorMs ?? null;
const CLK_TCK_GUARD_MIN_SUSPEND_S = CLK_TCK.guardMinSuspendS ?? null;
const CLK_TCK_ASSUMED_REASON = CLK_TCK.assumedReason ?? null;
const CLK_TCK_ESTIMATE = CLK_TCK.estimate ?? null;
/** 机器 uptime（秒）。与 `uptime`（进程）分开报：守卫的阈值以这台机器为量纲。 */
const HOST_UPTIME_S = (() => {
  try {
    const u = (require("node:os") as typeof import("node:os")).uptime();
    return Number.isFinite(u) ? Math.round(u) : null;
  } catch { return null; }
})();
/** agreement 的**分类**阈值（不是发布闸门）：超过它就算「内核与自报对不上」。 */
const EPOCH_AGREEMENT_MS = 10_000;

function detectKernelStart(startedAtIso: string): {
  boot_id: string | null;
  pid: number;
  proc_start_ticks: number | null;
  kernel_started_at: string | null;
  kernel_started_at_note: string | null;
  clk_tck_assumed: number;
  clk_tck_source: "confirmed" | "derived" | "assumed";
  epoch_agreement: "agree" | "disagree" | "unknown";
  epoch_delta_ms: number | null;
  /**
   * 2026-10-31 —— 把**推导的前提**做成读数。
   * 推导「kernel_started_at = btime + ticks/CLK_TCK」依赖「这台机器没挂起过」，
   * 而挂起留下的唯一痕迹就是：(now − btime) 与 /proc/uptime 的差。
   * ⇒ 有了它，derived 带着前提；没有它，前提在读数之外，推导的正确性只是没被推翻过。
   */
  suspend_total_s: number | null;
} {
  const pid = process.pid;
  let bootId: string | null = null;
  try {
    const raw = require("node:fs").readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    if (/^[0-9a-f-]{16,64}$/i.test(raw)) bootId = raw;
  } catch { /* 非 Linux 或不可读 ⇒ null */ }

  let ticks: number | null = null;
  try {
    const stat = require("node:fs").readFileSync("/proc/self/stat", "utf8");
    const close = stat.lastIndexOf(")");
    if (close >= 0) {
      const rest = stat.slice(close + 1).trim().split(/\s+/);
      const n = Number(rest[19]); // 第 22 字段（`')' 之后` 从 state 起算 ⇒ 索引 19）
      if (Number.isFinite(n)) ticks = n;
    }
  } catch { /* null */ }

  let btime: number | null = null;
  try {
    const stat = require("node:fs").readFileSync("/proc/stat", "utf8");
    const m = /^btime\s+(\d+)/m.exec(stat);
    if (m) btime = Number(m[1]);
  } catch { /* null */ }

  if (ticks === null || btime === null) {
    return {
      boot_id: bootId, pid, proc_start_ticks: ticks,
      kernel_started_at: null,
      kernel_started_at_note: "proc_btime_or_ticks_unavailable",
      clk_tck_assumed: CLK_TCK.value,
      clk_tck_source: CLK_TCK.source,
      epoch_agreement: "unknown",
      epoch_delta_ms: null,
      suspend_total_s: null,
    };
  }
  const candidateMs = (btime + ticks / CLK_TCK.value) * 1000;
  const selfMs = Date.parse(startedAtIso);
  // 自报值解析不了 ⇒ 只影响 agreement，不影响内核读数的发布
  const delta = Number.isFinite(selfMs) ? candidateMs - selfMs : null;
  const agreement: "agree" | "disagree" | "unknown" =
    delta === null ? "unknown" : Math.abs(delta) <= EPOCH_AGREEMENT_MS ? "agree" : "disagree";
  return {
    boot_id: bootId,
    pid,
    proc_start_ticks: ticks,
    kernel_started_at: new Date(candidateMs).toISOString(),
    kernel_started_at_note: null,
    clk_tck_assumed: CLK_TCK.value,
      clk_tck_source: CLK_TCK.source,
    epoch_agreement: agreement,
    epoch_delta_ms: delta === null ? null : Math.round(delta),
    suspend_total_s: suspendTotalSeconds(btime),
  };
}

/**
 * 累计挂起时长（秒）= 墙钟自开机以来 − /proc/uptime。
 *
 * btime 是开机时刻的**墙钟**（挂起期间照走），而 /proc/uptime 统计的是**不挂起**的时长
 * ⇒ 两者之差就是累计挂起。取不到（非 Linux / 读失败）⇒ null，不给 0。
 * 「0 秒挂起」与「不知道挂没挂起」在读数上必须不同：前者是推导的前提成立，后者是前提未知。
 */
function suspendTotalSeconds(btime: number | null): number | null {
  if (btime === null) return null;
  try {
    const os = require("node:os") as typeof import("node:os");
    const uptime = os.uptime();
    if (!Number.isFinite(uptime)) return null;
    const wall = Date.now() / 1000 - btime;
    const diff = wall - uptime;
    // btime 是整秒 ⇒ |diff| < 1s 的读数就是 0（不是负挂起）；明显为负 ⇒ 时钟不可信 ⇒ null
    if (!Number.isFinite(diff) || diff < -5) return null;
    return Math.max(0, Math.round(diff));
  } catch {
    return null;
  }
}

const BOOT_GIT_COMMIT = BOOT_GIT.commit;

/**
 * 2026-10-31 —— 窗口起点**在 boot 时算一次**，不要每次请求重算。
 *
 * 原来它是 per-request 的 `new Date(Date.now() - uptime*1000)`：毫秒舍入会让两次读数
 * 差 1ms ⇒ 而「flapping 判据」正是拿两次读数的 startedAt 比较 ⇒ **同一进程会被读成重启过**。
 * 一个用于证明“它没重启”的字段，自己每次都在变，是本末倒置。
 *
 * 稳定之后它才满足那条判据：`S2 === S1 ⇒ 没重启`。
 */
const startedAtIso = new Date(Date.now() - Math.floor(process.uptime() * 1000)).toISOString();

const BOOT_KERNEL_START = detectKernelStart(startedAtIso);

/**
 * 2026-10-31 —— **两条上传路径的两个逐字相同的生产者，收成一个**。
 *
 * 头像上传与文件上传各自写了一份 `earlyReject`（withCors + Connection: close）
 * 和一份 429 限流头（X-RateLimit-*）。计数报告实测：`x-ratelimit-limit` 等三个头各有 2 处写出点。
 * ⇒ 改一处只改了一半，而**没有任何测试会因为两处不一致而红**。
 *
 * 判据：这个值有几个生产者？>1 时，正确说法是「改掉了其中的 1/N」。
 */
function uploadEarlyReject(req: Request, res: Response): Response {
  // pre-drain 拒绝统一关闭连接：keepalive 上残留的 multipart 未读字节会把
  // 下一个请求读成垃圾。
  const wrapped = withCors(req, res);
  wrapped.headers.set("Connection", "close");
  return wrapped;
}

async function drainAndEarlyReject(
  req: Request,
  res: Response,
  maxDrainBytes = 16 * 1024 * 1024,
): Promise<Response> {
  // #6970 — Bun 1.3.x keeps an in-flight large request body open on the HTTP server loop if a
  // handler responds early without draining, causing subsequent requests on the same host to hang.
  // Discard chunks without buffering up to maxDrainBytes, then cancel and close the connection.
  if (req.body && !req.body.locked) {
    const reader = req.body.getReader();
    let drained = 0;
    try {
      while (drained < maxDrainBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        drained += value?.byteLength ?? 0;
      }
      if (drained >= maxDrainBytes) void reader.cancel().catch(() => {});
    } catch {
      // Ignore client abort / reset while draining.
    } finally {
      try { reader.releaseLock(); } catch {}
    }
  }
  return uploadEarlyReject(req, res);
}

function uploadRateLimitHeaders(
  rate: { resetAt: number; retryAfterMs?: number },
  limit: number = UPLOAD_RATE_MAX_PER_WINDOW,
): Record<string, string> {
  const headers: Record<string, string> = {
    "X-RateLimit-Limit": String(limit),
    "X-RateLimit-Remaining": "0",
    "X-RateLimit-Reset": String(Math.floor(rate.resetAt / 1000)),
  };
  if (rate.retryAfterMs) headers["Retry-After"] = String(Math.ceil(rate.retryAfterMs / 1000));
  return headers;
}

function withCors(req: Request, res: Response): Response {
  const headers = corsHeaders(req);
  for (const [k, v] of Object.entries(headers)) {
    res.headers.set(k, v);
  }
  // 2026-10-31 —— **「谁写的」比「谁先谁后」更抗重构**（外部复核：
  // 「头集合作第二主判据：它判『谁写的』，不判『谁先谁后』」）。
  // 部署在前面有 nginx / 任何反代时，客户端拿到的错误页可能不是我们写的：
  //   代理的 502/504 页面是 HTML，而我们的错误是 JSON —— 但只靠 content-type 判，
  //   等于要求每个客户端都记得先看 content-type。
  // ⇒ 加一个**静态**的产出者标记：同一个值永远不变，所以它不构成指纹
  //   （与 `version_role` / `git_commit` 那类「回答我站在哪一层」的头不是一回事）。
  // Preserve any route-specific exposed headers (e.g. Studio page metadata).
  if (res.headers.has("ETag")) res.headers.append("Access-Control-Expose-Headers", "ETag");
  res.headers.set("X-CommHub", "hub");
  return res;
}

/**
 * #426 — append `charset=utf-8` to text-y Content-Type headers that
 * omit it. Legacy Windows clients (PowerShell 5.1 Invoke-RestMethod /
 * Invoke-WebRequest) default to ISO-8859-1 when the charset is
 * unspecified, which double-encodes our clean UTF-8 payloads on the
 * way in.
 *
 * Applied to Responses whose Content-Type header we can't influence at
 * construction time — notably the MCP SDK transport, which builds its
 * own `text/event-stream` / `application/json` reply. Response headers
 * from `fetch` are mutable, so this rewrites in place rather than
 * reconstructing the Response (which would break streamed bodies).
 *
 * No-ops when: charset is already set, the type is binary
 * (application/octet-stream, image/*, video/*, application/pdf, etc.),
 * or the header is missing entirely.
 */
function withUtf8CharsetContentType(res: Response): Response {
  const ct = res.headers.get("content-type");
  if (!ct) return res;
  if (/;\s*charset=/i.test(ct)) return res;
  const trimmed = ct.trim();
  // Text-y types that legacy clients decode via charset. Everything
  // else (binary, opaque) is left alone.
  if (
    trimmed === "application/json" ||
    trimmed.startsWith("text/") ||
    trimmed.startsWith("application/json;") ||
    trimmed === "application/ld+json" ||
    trimmed === "application/xml"
  ) {
    res.headers.set("content-type", `${trimmed}; charset=utf-8`);
  }
  return res;
}

// ── WebSocket tmux sessions ────────────────────────
type TerminalData = { tmuxName: string; userId: string; tokenId: string };
const terminals = new Map<{ close(code: number, reason: string): void }, {
  userId: string; interval: ReturnType<typeof setInterval>;
}>();

function closeTerminals(userId: string) {
  for (const [ws, entry] of terminals) {
    if (entry.userId !== userId) continue;
    terminals.delete(ws);
    clearInterval(entry.interval);
    ws.close(1008, "session-revoked");
  }
}


// ── Task expiration patrol (every 5 minutes) ──
// Registered in startHub() (#476): this WRITES the DB, so it must never
// run as an import side effect — a tool/test importing this module with
// COMMHUB_DB unset would patrol the production database.
export function patrolExpiredTasks(): void {
  try {
    const retired = retireUnclaimedQueues();
    if (retired) console.log(`[patrol] retired ${retired} unclaimed queued delivery(s)`);
  } catch {
    console.warn("[patrol] unclaimed queue check failed");
  }
  try {
    if (isPlanEnabled()) releaseExpiredHolds();
  } catch {}
  try {
    const { expired, deferredCount } = patrolPendingTaskExpiry();
    if (deferredCount > 0) {
      console.log(`[patrol] deferred ${deferredCount} queued task(s) while target is actively working (#6246)`);
    }
    if (expired.length > 0) {
      console.log(`[patrol] expired ${expired.length} stale task(s)`);
      for (const task of expired) {
        evictTaskStageMemory(task.network_id, task.task_id);
        logTaskEvent(task.task_id, null, "expired", "patrol");
        // #3271 —— 只数「**从未取走**」那一批（consumed_at 为空）。
        // 取走过但没回报完成的（consumed_at < expires_at）不是「没人取」，把它们算进来，
        // 这个计数就退化成「过期了多少条」——那是另一个更没用的数。
        if ((task as any).consumed_at === undefined || (task as any).consumed_at === null) {
          noteNeverConsumedExpiry((task as any).to_name || (task as any).to_node_id || "(unknown)");
        }
      }
      // #500 — tell the sender, after commit (task-expiry-notice.ts).
      const notices = notifyExpiredTasks(expired);
      if (notices.length > 0) console.log(`[patrol] sent ${notices.length} expiry notice(s)`);
    }
  } catch {}
  // #2668 —— 投给「已离线」目标的陈年投递：超过 TTL（默认 30 分钟）就过期，并走与 TTL 相同的通知路径。
  // 只处理“目标明确不在”这一种；忙 ⇒ queued_behind_busy 告警，不在这里处置。
  try {
    const offlineDropped = expireDeliveredToOfflineTargets();
    if (offlineDropped.length > 0) {
      console.log(`[patrol] expired ${offlineDropped.length} task(s) queued to an offline target (#2668)`);
      for (const task of offlineDropped) {
        evictTaskStageMemory(task.network_id, task.task_id);
        logTaskEvent(task.task_id, "delivered", "expired", "patrol");
      }
      const notices = notifyExpiredTasks(offlineDropped as any);
      if (notices.length > 0) console.log(`[patrol] sent ${notices.length} offline-expiry notice(s)`);
    }
  } catch (e: any) {
    console.error(`[patrol] offline-delivery phase failed: ${e?.message || e}`);
  }
  // #519 — acked/running with no activity for COMMHUB_STALE_OPEN_TASK_HOURS
  // (default 0 = off) → expired, at most 500 per pass, no sender notice
  // (task-stale-open.ts). Its own try: a failure here must not hide the TTL phase.
  try {
    const stale = expireStaleOpenTasks();
    for (const task of stale) evictTaskStageMemory(task.network_id, task.task_id);
    if (stale.length > 0) console.log(`[patrol] closed ${stale.length} stale acked/running task(s) (#519)`);
  } catch (e: any) {
    console.error(`[patrol] stale-open phase failed: ${e?.message || e}`);
  }
}

// #758 — acked/running tasks whose node went idle/offline after starting them
// and never replied: one task.orphan_suspected event + one sender notice per
// task (task-orphan.ts). Status untouched. Same 5-minute timer as the TTL patrol.
export function patrolOrphanTasks(): void {
  try {
    const flagged = flagOrphanTasks();
    if (flagged.length > 0) console.warn(`[patrol] flagged ${flagged.length} orphan-suspected task(s), notified ${flagged.filter((f) => f.notified).length}`);
  } catch (e: any) {
    console.error(`[patrol] orphan phase failed: ${e?.message || e}`);
  }
}

function patrolDeliveredStaleTasks(): void {
  // #2571 —— watcher 现在按“目标节点此刻是否 working”分流写两类事件，但仍然是**同步**
  // （db.run 是同步的）：巡逻旁路绝不因为 await 打乱调度时序。
  try {
    const result = recordDeliveredStaleEvents();
    if (result.inserted > 0) {
      console.warn(`[patrol] recorded ${result.inserted} delivered-stale/queued-behind-busy task warning(s)`);
    }
  } catch (error: any) {
    console.error(`[patrol] delivered-stale watcher failed: ${error?.message || error}`);
  }
}

// #434 — test-safety seam, same signature as PR #438 so the two branches
// merge cleanly. Wraps the sole Bun.serve config in a factory so
// integration tests can request an OS-assigned ephemeral port
// (`bootServer({ port: 0 })`) and read the actual bound port back from
// the returned server. In an aggregate `bun test` run only the FIRST test
// file's import boots the default server (module cache) — later files'
// PORT env is ignored, so a suite that hard-codes its own port gets
// ConnectionRefused on every fetch while still "running" (审查修复 per
// 通信龙 #461 review, finding 2). Suites boot a private instance via this
// seam instead. #438 additionally moves the default boot below under
// `import.meta.main`; until that lands, import keeps booting (pre-#434
// behavior) so the not-yet-migrated suites stay green.
//
// Note: `opts.port ?? PORT` uses nullish-coalescing on purpose — `||`
// would swallow a legitimate `0`. Same for hostname.
export function bootServer(opts?: { port?: number; hostname?: string; voiceRealtimeStreamPost?: RealtimeStreamPost; storageCompleteFn?: typeof completeStorageUpload; externalAuthDeps?: Partial<Pick<ExternalAuthRouterDeps, "socialFetcher" | "googleFetcher" | "verifyGoogleIdToken" | "smsSender">> }): ReturnType<typeof Bun.serve> {
ensureSessionRequestsTable(db);   // #4821 只读 session 请求通道（daemon 拉、Hub 存结果）
ensureTenantQuotaSchema(db);      // #6952 幂等建空表（默认关零行为变化）
ensureAuthIdentitiesSchema(db);   // #6949 幂等建双栈 user_identities 表（默认关零行为变化）
const federationRouter = createFederationRouter(db, resolveToken);
const federationMessages = startFederationMessaging();
const externalAuthRouter = createExternalAuthRouter({ db, registrationClosed, logAudit, ...opts?.externalAuthDeps });
const runCompleteStorageUpload = opts?.storageCompleteFn ?? completeStorageUpload;
const guardNetworkSse = (req: Request, networkId: string | null | undefined): { ok: true; release?: () => void } | { ok: false; response: Response } => {
  if (!networkId || !isTenantQuotasEnabled()) return { ok: true };
  const freeze = checkNetworkNotFrozen(db, networkId);
  if (!freeze.ok) return { ok: false, response: withCors(req, Response.json(publicQuotaErrorBody(freeze), { status: 403 })) };
  const tier = resolveNetworkTier(db, networkId);
  const limit = getTierQuotaLimits(tier).sse_limit;
  const slot = tryReserveNetworkSseSlot(networkId, limit);
  if (!slot.ok) {
    cloudTenantRateMonitor.recordQuotaHit("sse_connections");
    return {
      ok: false,
      response: withCors(req, Response.json({
        ok: false, error: "quota_exceeded", quota: "sse_connections", quota_kind: "sse_connections",
        limit, used: slot.active, tier, upgrade_hint: "anet_plan_pro",
      }, { status: 429 })),
    };
  }
  return { ok: true, release: slot.release };
};
const nodeSessionControl = createNodeSessionControlRelay();
const voiceControl = createVoiceControlRelay();
let boundLocalPort = opts?.port ?? PORT;
const tunnelClient = createTunnelClientManager({ db, getLocalPort: () => boundLocalPort });
activeTunnelOriginGetter = () => tunnelClient.getActiveOrigin();
const sessionSourceTransport = createSessionSourceTransport({ enabled: process.env.COMMHUB_SOURCE_FORK_PREVIEW === "1",
  directoryEnabled: process.env.COMMHUB_SOURCE_DIRECTORY_PREVIEW === "1", projectEnabled: process.env.COMMHUB_PROJECT_NEW_SESSION_PREVIEW === "1" });
const MAX_RELAY_REQUEST_BODY_BYTES = MAX_REMOTE_UPLOAD_BYTES + 20 * 1024 * 1024;
// #6970 — Exact single-source-of-truth matcher for streaming upload relay PUTs (same pattern as FILE_ID_REGEX).
// Any other path (including nested /api/uploads/relay/foo/bar) MUST stay under the 13 MiB non-relay ceiling.
const UPLOAD_RELAY_PUT_PATH_RE = /^\/api\/uploads\/relay\/([A-Za-z0-9_-]{8,64})$/;
class PayloadTooLargeError extends Error {
  readonly status = 413;
  constructor() {
    super("payload_too_large");
    this.name = "PayloadTooLargeError";
  }
}
const uploadRelayTickets = createUploadRelayTicketStore();
const served = Bun.serve({
  port: opts?.port ?? PORT,
  hostname: opts?.hostname ?? HOST,
  idleTimeout: 255, // max value: keep SSE & large relay upload connections alive (seconds)
  // #6970 — Allow PUT /api/uploads/relay/:file_id to stream up to MAX_REMOTE_UPLOAD_BYTES (500 MiB)
  // directly to upstream storage without buffering on disk; all other routes enforce the original
  // MAX_REQUEST_CONTENT_LENGTH (13 MiB) ceiling via both Content-Length fast-reject and a streaming
  // byte-capped Request body wrapper right at the top of fetch().
  maxRequestBodySize: MAX_RELAY_REQUEST_BODY_BYTES,
  // #695 —— fetch 处理器抛出时不要让 Bun 回默认的非 JSON 500;带上异常 message,
  //   /mcp 客户端按 JSON-RPC 读 error.message,REST 客户端按 { ok:false, message } 读。
  error: (err) => buildServeErrorResponse(err),

  async fetch(rawReq, rawServer) {
    // 2026-11-11 安全排查 —— COMMHUB_ALLOWED_PEER_IPS：Hub 端口只接这些对端（外加本机回环）。
    // 生产 :9200 直接暴露在公网，但真正的来路只有本机（frp、本机节点）和 https 反代那台机器；
    // 没有云安全组权限时，在 Hub 里把其它来源挡在门外。不设 = 不限制（旧行为）。
    if (!peerAllowed(rawServer?.requestIP?.(rawReq)?.address ?? null)) {
      return new Response(JSON.stringify({ ok: false, error: "peer_not_allowed" }), { status: 403, headers: { "Content-Type": "application/json", Connection: "close" } });
    }
    const url = new URL(rawReq.url, `http://localhost:${PORT}`);
    const isUploadRelayPut = rawReq.method === "PUT" && UPLOAD_RELAY_PUT_PATH_RE.test(url.pathname);
    const isHubImportPost = rawReq.method === "POST" && url.pathname === "/api/hub/import";
    const routeMaxRequestBytes = isHubImportPost ? MAX_HUB_BUNDLE_BYTES : MAX_REQUEST_CONTENT_LENGTH;
    let bodyLimitExceeded = false;
    let cappedRawReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let req: Request = rawReq;
    let server = rawServer;
    if (!isUploadRelayPut && rawReq.method !== "OPTIONS") {
      const rawCl = rawReq.headers.get("content-length");
      if (rawCl !== null) {
        const declaredCl = Number(rawCl);
        if (Number.isFinite(declaredCl) && declaredCl > routeMaxRequestBytes) {
          return recordRouteTiming(rawReq, performance.now(), await drainAndEarlyReject(rawReq, Response.json({ ok: false, error: "payload_too_large" }, { status: 413 })));
        }
      }
      if (rawReq.body && rawReq.method !== "GET" && rawReq.method !== "HEAD") {
        let seenBytes = 0;
        const cappedBody = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              if (!cappedRawReader) cappedRawReader = rawReq.body!.getReader();
              const { done, value } = await cappedRawReader.read();
              if (done) {
                controller.close();
                return;
              }
              if (!value || value.byteLength === 0) return;
              seenBytes += value.byteLength;
              if (seenBytes > routeMaxRequestBytes) {
                bodyLimitExceeded = true;
                controller.error(new PayloadTooLargeError());
                return;
              }
              controller.enqueue(value);
            } catch (e) {
              controller.error(e);
            }
          },
          cancel(reason) {
            if (bodyLimitExceeded) return;
            if (cappedRawReader) void cappedRawReader.cancel(reason).catch(() => {});
            else if (rawReq.body && !rawReq.body.locked) void rawReq.body.cancel(reason).catch(() => {});
          },
        });
        req = new Request(rawReq.url, {
          method: rawReq.method,
          headers: rawReq.headers,
          body: cappedBody,
          signal: rawReq.signal,
        });
        const cachedPeerIp = rawServer?.requestIP?.(rawReq) ?? null;
        if (rawServer) {
          server = new Proxy(rawServer, {
            get(target, prop) {
              if (prop === "requestIP") {
                return (rArg: Request) => (rArg === req ? cachedPeerIp : target.requestIP(rArg));
              }
              const value = Reflect.get(target, prop, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        }
      }
    }
    const dispatchInner = async (): Promise<Response | undefined> => {
      try {
        const res = await (async (): Promise<Response | undefined> => {

    // ── CORS preflight ──
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(req) });
    }

    if (url.pathname === directoryPath || url.pathname === "/api/federation/v1/tasks" || url.pathname === "/api/federation/v1/replies") {
      if (!federationMessages) return Response.json({ ok: false, error: "federation_messaging_disabled" }, { status: 503, headers: {"Cache-Control":"no-store"} });
      return federationMessages.inbound(req, url, server?.requestIP?.(req)?.address);
    }
    if (url.pathname === "/.well-known/anet-hub.json") {
      return withCors(req, await federationRouter(req, url, server?.requestIP?.(req)?.address));
    }
    // Federation proofs have no authority on local interfaces, even in dev-open mode.
    if (req.headers.has("x-anet-hub") || req.headers.has("x-anet-key") || req.headers.has("x-anet-signature") ||
        req.headers.has("x-anet-time") || req.headers.has("x-anet-nonce")) {
      return Response.json({ok:false,error:"federation_denied"},{status:403,headers:{"Cache-Control":"no-store"}});
    }
    if (url.pathname === "/api/federation/directory") {
      return withCors(req, await clientDirectory(req, url, federationMessages));
    }
    if (process.env.COMMHUB_FEDERATION_MESSAGING === "1" && url.pathname !== "/mcp" && requestToken(req)) {
      const fedAuth = resolveRequestAuth(req);
      // Short-circuit confirmed human session/CLI tokens and unbound non-node
      // network tokens without querying nodes/tasks/inbox.
      if (fedAuth?.tokenId
          && (fedAuth.isNodeChild
            || (fedAuth.networkId != null && (fedAuth.boundNodeId != null || !!fedAuth.tokenName?.startsWith("node:"))))
          && externalWork(db, fedAuth.tokenId)) {
        return Response.json({ok:false,error:"federation_restricted"},{status:403,headers:{"Cache-Control":"no-store"}});
      }
    }
    if (url.pathname.startsWith("/api/federation/")) {
      return withCors(req, await federationRouter(req, url, server?.requestIP?.(req)?.address));
    }

    // ── WebSocket: tmux terminal ──
    const wsMatch = url.pathname.match(/^\/ws\/tmux\/([a-zA-Z0-9_-]+)$/);
    if (wsMatch) {
      const tmuxErr = requireTmuxAccess(req, server);
      if (tmuxErr) return withCors(req, tmuxErr);
      const auth = resolveRequestAuth(req);
      if (!auth?.tokenId) return Response.json({ error: "unauthorized" }, { status: 401 });
      const data: TerminalData = { tmuxName: wsMatch[1]!, userId: auth.userId, tokenId: auth.tokenId };
      if (rawServer.upgrade(rawReq, { data } as any)) return;
    }

    // ── MCP Streamable HTTP endpoint ──
    if (url.pathname === "/mcp") {
      const authErr = requireAuth(req);
      if (authErr) return withCors(req, authErr);
      const clientIP = getClientIP(req, server);
      // V3: resolve token → enforce network_id in all MCP tools.
      // utok_ (user token, not network-bound) is allowed — the tool layer
      // scopes to the user's accessible networks. Without this Dashboard
      // (which logs in as a user) cannot call send_task.
      const token = requestToken(req);
      const authCtx = resolveRequestAuth(req);
      if (authCtx?.isNodeChild && externalWork(db,authCtx.tokenId))
        return Response.json({ok:false,error:"federation_restricted"},{status:403});
      const enforceNetId = authCtx?.networkId || null;
      // A resolved node token speaks as that node. A token whose name is not
      // `node:` (the registration network token) keeps the username. Only a
      // `node:` token refused as not_owner / bound_node_missing / ambiguous
      // is impersonation, and must not fall through to a client-supplied from.
      let callerAlias: string | null = authCtx?.username || null;
      let callerIdentityRejected = false;
      if (token?.startsWith("ntok_")) {
        const resolvedCaller = authCtx?.tokenId ? resolveNodeCaller(authCtx.tokenId) : null;
        if (resolvedCaller?.ok) callerAlias = resolvedCaller.alias;
        else if (resolvedCaller && resolvedCaller.reason !== "not_a_node_token") { // board679-plain-ntok
          callerAlias = null;
          callerIdentityRejected = true;
        }
      }
      // 2026-11-23 —— GET /mcp 是 SDK 的 standalone SSE 流。这个 Hub 是 stateless 的
      // （transport 每请求新建、响应后即 close），所以这条流**从来不会推任何东西**：
      // 客户端连上就断、断完再连 —— 线上实测 8 次/秒，每条还先建一台 McpServer（105 个工具）。
      // MCP 规范允许服务端用 405 表示「本端点不提供 SSE 流」，SDK 客户端对 405 的处理是
      // 「正常情况、直接返回、不报错不重连」（client/streamableHttp.js `openSseStream`），
      // 所以这里统一回 405，且发生在建实例之前。
      // 对老 agent-node 的影响：它们现在拿到的本来就是「立刻关闭的流」（等价无推送），换成 405
      // 只会让它们安静下来（不再反复重连），不会丢任何消息 —— 消息走 /events/:session 与轮询。
      if (req.method === "GET") {
        return withCors(req, Response.json({
          jsonrpc: "2.0",
          error: { code: -32000, message: "Method Not Allowed: this stateless Hub does not expose an MCP SSE stream; use /events/:session" },
          id: null,
        }, { status: 405, headers: { Allow: "POST, DELETE" } }));
      }
      // #2363 —— 在飞计数：从进入 /mcp 到 MCP server 关闭。Hub 的内存与“同时在飞的
      // 请求数”成正比（隔离实测 ≈1.2–1.4 MB/条；顺序 54 条/秒时 RSS 完全平稳），
      // 所以这个数比 req/s 更能解释 RSS 尖峰。只观测，不拦请求。
      enterMcpInflight();
      let mcpInflightSettled = false;
      const settleMcpInflight = (): void => {
        if (mcpInflightSettled) return;
        mcpInflightSettled = true;
        leaveMcpInflight();
      };
      // 2026-10-01 —— /api/stats/routes 里 POST /mcp 是最大的一项(生产 15 req/s),但看不出是哪个工具。
      // 请求体我们自己读一次、解析一次,只取 method / params.name 做路由标签(mcpRouteLabel),
      // 解析结果作为 parsedBody 交给 transport,不重复解析。没有 Content-Length 或超过 MCP_LABEL_MAX_BYTES
      // 的请求体不碰,由 transport 照旧自己读。不是合法 JSON 时不传 parsedBody:transport 读已消费的
      // body 失败,落进它自己的 catch,回的仍是原来那条 -32700「Parse error: Invalid JSON」(测试钉住)。
      let mcpParsedBody: unknown;
      if (req.method === "POST") {
        const declared = Number(req.headers.get("content-length"));
        if (req.headers.has("content-length") && Number.isFinite(declared) && declared <= MCP_LABEL_MAX_BYTES) {
          try { mcpParsedBody = JSON.parse(await req.text()); } catch { mcpParsedBody = undefined; }
        }
        labelRoute(req, mcpParsedBody === undefined ? "?" : mcpRouteLabel(mcpParsedBody));
      }
      // SSE returns before async tool completion. Wait for the remote ACK
      // before returning this server to the pool, including unlabelled POSTs.
      const call = (mcpParsedBody as any)?.params;
      const enableJsonResponse = !!federationMessages && req.method === "POST" && (
          !mcpParsedBody || Array.isArray(mcpParsedBody) ||
          (call?.name === "send_task" && String(call.arguments?.alias).includes("@")) ||
          ["send_reply", "send_peer_reply", "report_completion"].includes(call?.name));
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse });
      // #478:tools/list 按调用者过滤;X-Anet-Tools: all / ?tools=all 时节点令牌也列出协议工具。
      // 复用池的键由这同一个对象生成（CREATE_SERVER_FIELDS = 全部字段，见 createServer 上方注释）。
      // 调用方 IP 不进池子的键（见 request-memo.ts setRequestClientIP），每个请求单独设置。
      const { server: mcpServer, key: mcpServerKey } = acquireServer({
        enforceNetworkId: enforceNetId,
        enforceUserId: authCtx?.userId || null,
        callerAlias,
        callerTokenIsNetwork: !!token?.startsWith("ntok_"),
        callerTokenId: authCtx?.tokenId || null,
        includeProtocolTools: wantsAllTools(req, url),
        callerIdentityRejected, enableJsonResponse,
      });
      let response: Response;
      let poolEligible = true;
      try {
        // 池子复用同一实例 ⇒ 上一请求的权限/身份缓存必须清零（见 request-memo.ts）。
        resetRequestMemo(mcpServer);
        setRequestClientIP(mcpServer, clientIP);
        await mcpServer.connect(transport);
        response = await transport.handleRequest(req, mcpParsedBody === undefined ? undefined : { parsedBody: mcpParsedBody });
        // 服务端错误（5xx）说明这台实例状态不明 ⇒ 不回池，交给 GC。
        poolEligible = shouldPoolServer(response);
      } catch (e) {
        settleMcpInflight();
        throw e; // 抛异常路径：实例直接丢弃，不回池
      }
      // Disconnect after response to prevent McpServer leak（复用池：close 之后 _transport 会清空，
      // 所以这台 server 可以接着服务下一次同上下文请求；不 close 会造成 Handler 泄漏）。
      // 只有 close 成功、且这次不是 5xx 才放回池子：状态不明的实例宁可丢给 GC 也不要复用。
      setImmediate(() => {
        mcpServer.close()
          .then(() => { if (poolEligible) releaseServer(mcpServerKey, mcpServer); })
          .catch(() => {})
          .finally(settleMcpInflight);
      });
      // #426: the MCP SDK's WebStandardStreamableHTTPServerTransport builds
      // its own Response with `Content-Type: text/event-stream` (or
      // `application/json` for JSON-mode) but WITHOUT charset. Legacy
      // Windows clients (PowerShell 5.1 Invoke-WebRequest / RestMethod)
      // default to ISO-8859-1 when the charset is unspecified and 双重-
      // 编码 our clean UTF-8 payload on the way in — the reported
      // mojibake is client-side, but the header is what tells them to
      // guess. We can't tell the SDK to add it, so wrap the response and
      // rewrite the header. Streamed bodies (SSE) pass through untouched
      // because Response takes the original ReadableStream verbatim.
      return withUtf8CharsetContentType(response);
    }

    // ── #461 SSE network observer stream ──
    // GET /events/network/:network_id → 网络级摘要事件（new_task / new_reply
    // routing metadata only, no content）。Dashboard 用它实时感知第三方流量,
    // 退役 15s 软轮询。MUST be matched before the generic /events/(.+) route
    // below, which would otherwise swallow the path as a session name.
    //
    // Auth mirrors /events/:session's three paths:
    //   1. legacy AUTH_TOKEN (master) → any network
    //   2/3. ntok_ / utok_ → must CURRENTLY be a member of the requested
    //        network. Membership is checked unconditionally — there is NO
    //        token-bound-network shortcut (审查修复 per 通信龙 #461 review,
    //        finding 1). Since #488 removeNetworkMember also revokes the
    //        user's tokens and resolveToken refuses a non-member's ntok.
    const netEventsMatch = url.pathname.match(/^\/events\/network\/(.+)$/);
    if (netEventsMatch && req.method === "GET") {
      const authErr = requireAuth(req);
      if (authErr) return authErr;
      const observedNetId = decodeURIComponent(netEventsMatch[1]);
      const authCtx = resolveRequestAuth(req);
      if (!authCtx && isLegacyAuthToken(req)) {
        const obsSse = guardNetworkSse(req, observedNetId);
        if (!obsSse.ok) return obsSse.response;
        return createNetworkObserverStream(observedNetId, { onClose: obsSse.release, signal: req.signal });
      }
      if (!authCtx) {
        return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 403 }));
      }
      const observerRole = restCallerNetworkRole(authCtx, observedNetId);
      if (!observerRole) {
        return withCors(req, Response.json({ ok: false, error: "not a member of this network" }, { status: 403 }));
      }
      const streamDenied = restNodeDenied(req, authCtx, "SSE /events/network/:id", (id) => streamVerdict(id, "network"));
      if (streamDenied) return streamDenied;
      const obsSse = guardNetworkSse(req, observedNetId);
      if (!obsSse.ok) return obsSse.response;
      // 多用户 Agent 权限:受限成员收到自己是一端的路由事件,以及授权 Agent 时间线上的事件
      // (#563:与 /api/tasks 的 addAgentTimelineScope 同一判据 —— 一端是看得见的 Agent,另一端是
      // 看得见的 Agent 或不是本网络任何 Agent;另一端是看不见的 Agent 的事件不推)。
      if (isAgentRestricted(authCtx.userId, observedNetId)) {
        const me = authCtx.username;
        const userId = authCtx.userId;
        const collides = usernameIsAgentAlias(observedNetId, me);
        // 授权与 Agent 名单每条事件都现查太贵;缓存 5 秒(授权撤销最多晚 5 秒对推送生效)。
        let cache: { at: number; visible: Set<string>; agents: Set<string> } | null = null;
        const sets = () => {
          if (!cache || Date.now() - cache.at > 5_000) {
            const visible = new Set(visibleAgents(userId, observedNetId).aliases);
            const agents = new Set(db.all<{ alias: string }>(
              "SELECT alias FROM sessions WHERE network_id = ?1 AND alias IS NOT NULL UNION SELECT alias FROM nodes WHERE network_id = ?1 AND alias IS NOT NULL",
              observedNetId,
            ).map((r) => r.alias));
            cache = { at: Date.now(), visible, agents };
          }
          return cache;
        };
        return createNetworkObserverStream(observedNetId, {
          subscriberUserId: authCtx.userId,
          eventTransform: createSseModelRedactor(observedNetId, modelVisibilityCallerFromAuth(authCtx)),
          onClose: obsSse.release,
          signal: req.signal,
          eventFilter: (event) => {
            if (typeof event.task_id === "string" && event.task_id.startsWith("fed_out_") &&
                db.get("SELECT 1 FROM tasks WHERE task_id=?1 AND network_id=?2 AND from_node_id IS NULL",event.task_id,observedNetId)) return false;
            if (event.from === me || event.to === me) return true;
            if (collides) return false;
            const { visible, agents } = sets();
            const from = typeof event.from === "string" ? event.from : null;
            const to = typeof event.to === "string" ? event.to : null;
            const vis = (a: string | null) => !!a && visible.has(a);
            const otherOk = (a: string | null) => vis(a) || (!!a && !agents.has(a));
            return (vis(to) && otherOk(from)) || (vis(from) && otherOk(to));
          },
        });
      }
      return createNetworkObserverStream(observedNetId, {
        subscriberUserId: authCtx.userId,
        eventTransform: createSseModelRedactor(observedNetId, modelVisibilityCallerFromAuth(authCtx)),
        onClose: obsSse.release,
        signal: req.signal,
      });
    }

    // GET /events/users/me?network_id=... → Desktop/user-client stream.
    // This is intentionally keyed by authenticated user_id, not alias.
    // Desktop must use its utok_; ntok_ is a node credential and cannot
    // subscribe to user channels.
    if (url.pathname === "/events/users/me" && req.method === "GET") {
      const authErr = requireAuth(req);
      if (authErr) return authErr;
      const token = requestToken(req);
      if (!token?.startsWith("utok_")) {
        return withCors(req, Response.json({ ok: false, error: "user_token_required" }, { status: 403 }));
      }
      const authCtx = resolveRequestAuth(req);
      if (!authCtx) {
        return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 403 }));
      }
      const networkId = url.searchParams.get("network_id");
      if (!networkId) {
        return withCors(req, Response.json({ ok: false, error: "network_id required" }, { status: 400 }));
      }
      const role = restCallerNetworkRole(authCtx, networkId);
      if (!role) {
        return withCors(req, Response.json({ ok: false, error: "not a member of this network" }, { status: 403 }));
      }
      const userSse = guardNetworkSse(req, networkId);
      if (!userSse.ok) return userSse.response;
      return withCors(
        req,
        createUserEventStream(networkId, authCtx.userId, decisionHandshake(networkId, authCtx.userId), {
          eventTransform: createSseModelRedactor(networkId, { humanUserId: authCtx.userId }),
          onClose: userSse.release,
          signal: req.signal,
        }),
      );
    }

    // ── SSE push: Agent 实时接收任务推送 ──
    // GET /events/知识哥 → 保持长连接，send_task 时秒推
    const eventsMatch = url.pathname.match(/^\/events\/(.+)$/);
    if (eventsMatch && req.method === "GET") {
      const authErr = requireAuth(req);
      if (authErr) return authErr;
      const sessionName = decodeURIComponent(eventsMatch[1]);
      const token = requestToken(req);
      const authCtx = resolveRequestAuth(req);
      const scopedNetId = authCtx?.networkId || url.searchParams.get("network_id");

      // ── Path 1: legacy AUTH_TOKEN (master token) — unchanged when quotas OFF ──
      if (!authCtx && isLegacyAuthToken(req)) {
        if (scopedNetId) {
          const session = db.get<any>(
            "SELECT 1 FROM sessions WHERE alias = ?1 AND network_id = ?2",
            sessionName, scopedNetId
          );
          if (!session) return withCors(req, Response.json({ ok: false, error: "session not in requested network" }, { status: 403 }));
        }
        const resolvedLegacyNet = resolveLegacySseNetworkId(db, sessionName, scopedNetId);
        if (!resolvedLegacyNet.ok) return withCors(req, Response.json(resolvedLegacyNet.body, { status: 403 }));
        const sse = guardNetworkSse(req, resolvedLegacyNet.networkId);
        if (!sse.ok) return sse.response;
        return createSSEStream(sessionName, scopedNetId, { onClose: sse.release, signal: req.signal });
      }

      // ── Path 2: ntok_ (network-bound agent token) — pre-#247 behavior preserved ──
      if (token?.startsWith("ntok_")) {
        if (!authCtx || !scopedNetId) {
          return withCors(req, Response.json({ ok: false, error: "network-scoped token required for SSE" }, { status: 403 }));
        }
        const role = restCallerNetworkRole(authCtx, scopedNetId);
        if (!role) return withCors(req, Response.json({ ok: false, error: "not a member of this network" }, { status: 403 }));
        const session = db.get<any>(
          "SELECT 1 FROM sessions WHERE alias = ?1 AND network_id = ?2",
          sessionName, scopedNetId
        );
        if (!session && authCtx.networkId !== scopedNetId) {
          return withCors(req, Response.json({ ok: false, error: "session not in requested network" }, { status: 403 }));
        }
        const streamDenied = restNodeDenied(req, authCtx, "SSE /events/:session", (id) => streamVerdict(id, {
          alias: sessionName,
          nodeId: db.get<{ node_id: string | null }>("SELECT node_id FROM sessions WHERE alias = ?1 AND network_id = ?2", sessionName, scopedNetId)?.node_id ?? null,
        }));
        if (streamDenied) return streamDenied;
        // #507 — the node's OWN stream is node-scoped: at most one per (network,
        // alias), newest wins. Own means the resolved node id equals this stream's
        // node id. A matching token name is not enough, and a monitor never supersedes.
        const resolvedCaller = authCtx.tokenId ? resolveNodeCaller(authCtx.tokenId) : null;
        const streamNodeId = streamOwnerNodeId(sessionName, scopedNetId);
        if (
          resolvedCaller?.ok
          && resolvedCaller.kind === "node"
          && resolvedCaller.nodeId
          && streamNodeId
          && resolvedCaller.nodeId === streamNodeId
          && resolvedCaller.networkId === scopedNetId
        ) {
          const sse = guardNetworkSse(req, scopedNetId);
          if (!sse.ok) return sse.response;
          const info = nodeSubscriberInfo(req, server, authCtx.tokenId, sessionName, scopedNetId);
          if (!info.nodeId) info.nodeId = resolvedCaller.nodeId;
          return createSSEStream(sessionName, scopedNetId, { subscriberUserId: authCtx.userId, node: info, onClose: sse.release, signal: req.signal });
        }
        const sse = guardNetworkSse(req, scopedNetId);
        if (!sse.ok) return sse.response;
        return createSSEStream(sessionName, scopedNetId, { subscriberUserId: authCtx.userId, onClose: sse.release, signal: req.signal });
      }

      // ── Path 3 (#247): utok_ (user token, dashboard SSE path) — 4 gates ──
      //
      // Pre-#247 the only V3 path required `ntok_` and rejected `utok_` outright,
      // which locked the dashboard out of SSE (the dashboard proxy authenticates
      // with the user's `utok_`). That broke real-time chat updates — replies
      // were persisted but never live-pushed to the UI.
      //
      // Auth-scoping rules (all four must pass — see #247 design):
      //   gate 1: token resolves to a valid user context (authCtx non-null)
      //   gate 2: network scope is explicit — `utok_` has no implicit network,
      //           so the caller must pass `?network_id=<id>`
      //   gate 3: user is a member of that network (any role: owner / admin / member)
      //   gate 4: channel-ownership — one of:
      //           (a) sessionName === own username (the dashboard's default channel —
      //               `send_reply` pushes to the original sender's alias which equals
      //               the dashboard user's username; NO `sessions` row required for
      //               this branch since the dashboard user is not a registered agent)
      //           (b) sessionName is an existing agent alias in `scopedNetId`
      //               (lets members monitor agents within their network)
      //
      // Security: rule 4(a) uses strict equality, so a `utok_` user cannot subscribe
      // to another user's username channel (no cross-user eavesdrop). Rule 4(b) is
      // scoped to `scopedNetId` + gate 3 membership, so cross-network eavesdrop is
      // blocked too. There is intentionally NO org-admin bypass — even users with
      // global `admin` role must be a member of the network they want to listen on.
      if (!authCtx) {
        return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 403 }));
      }
      if (!scopedNetId) {
        return withCors(req, Response.json({
          ok: false,
          error: "network_id required (utok has no implicit network; pass ?network_id=<id>)"
        }, { status: 403 }));
      }
      const utokRole = restCallerNetworkRole(authCtx, scopedNetId);
      if (!utokRole) {
        return withCors(req, Response.json({ ok: false, error: "not a member of this network" }, { status: 403 }));
      }
      if (sessionName === authCtx.username) {
        // 多用户 Agent 权限:受限成员的用户名撞上本网络某个 Agent 的 alias 时,这个频道其实是那个
        // Agent 的任务流 —— 不给订阅(入网时已拦撞名,这里兜住 Agent 之后才注册同名 alias 的情况)。
        if (isAgentRestricted(authCtx.userId, scopedNetId) && usernameIsAgentAlias(scopedNetId, authCtx.username)) {
          return withCors(req, Response.json({
            ok: false,
            error: "channel not allowed: must be your username or an existing agent in your network"
          }, { status: 403 }));
        }
        const sse = guardNetworkSse(req, scopedNetId);
        if (!sse.ok) return sse.response;
        return createSSEStream(sessionName, scopedNetId, { subscriberUserId: authCtx.userId, onClose: sse.release, signal: req.signal });
      }
      // 多用户 Agent 权限:Agent 频道推的是**所有人**发给这个 Agent 的任务原文,
      // 受限成员即使被授权了这个 Agent 也不能订阅(他只该看到自己与它的往来,走自己的用户名频道)。
      // 与「频道不存在」同一个 403 文案,不给 alias 探测留差异。
      if (isAgentRestricted(authCtx.userId, scopedNetId)) {
        return withCors(req, Response.json({
          ok: false,
          error: "channel not allowed: must be your username or an existing agent in your network"
        }, { status: 403 }));
      }
      const utokSession = db.get<any>(
        "SELECT 1 FROM sessions WHERE alias = ?1 AND network_id = ?2",
        sessionName, scopedNetId
      );
      if (!utokSession) {
        return withCors(req, Response.json({
          ok: false,
          error: "channel not allowed: must be your username or an existing agent in your network"
        }, { status: 403 }));
      }
      const sse = guardNetworkSse(req, scopedNetId);
      if (!sse.ok) return sse.response;
      return createSSEStream(sessionName, scopedNetId, { subscriberUserId: authCtx.userId, onClose: sse.release, signal: req.signal });
    }

    // ── V3: License endpoints ──
    // 🔴 2026-10-29 admin：「license 删掉吧」。
    // 这两个端点原本是 v0.6 试用/激活码体系的遗留路径，开源后没有任何真实用途：
    //   GET  /api/license            —— 读 licenses 表第一行（trial/pro + 剩余天数）
    //   POST /api/license/activate   —— 收一个 "anet-" 前缀的串，先 DELETE FROM licenses 再写一条
    //                                  （而且**完全没有鉴权**，见 #3199）
    // 现已移除；命中时按未知路径处理（404），不再保留兼容壳。
    if (url.pathname === "/api/hub/capabilities" && req.method === "GET") {
      return withCors(req, Response.json(getHubCapabilities({ registrationClosed: registrationClosed() }), { headers: { "Cache-Control": "no-store" } }));
    }

    // ── Track 1 PR2 (#6936 / #6925): 120s QR pairing redeem (public) & loopback-only local tunnel control ──
    if (url.pathname === "/api/auth/pair/redeem" && req.method === "POST") {
      const noStore = (body: unknown, status = 200) => withCors(req, Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } }));
      let body: Record<string, unknown>;
      try { body = await req.json() as Record<string, unknown>; } catch { return noStore({ ok: false, error: "invalid JSON" }, 400); }
      const st = tunnelClient.getStatus();
      const res = tunnelClient.pairStore.redeem({
        pairCode: body?.pair_code, clientLabel: body?.client_label, clientKind: body?.client_kind,
        clientIp: getLoginClientIp(req, server?.requestIP?.(req)?.address ?? null), userAgent: req.headers.get("user-agent"),
        tunnelEnabled: st.enabled, currentSlug: st.slug, issueToken: issueUserToken,
      });
      return noStore(res.body, res.status);
    }
    if (url.pathname.startsWith("/api/local/tunnel/")) {
      const noStore = (body: unknown, status = 200) => withCors(req, Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } }));
      if (!isLoopbackTunnelControlRequest(req, server?.requestIP?.(req)?.address ?? null)) return noStore({ ok: false, error: "local_tunnel_control_loopback_only" }, 403);
      const token = requestToken(req, { allowQueryToken: false });
      const resolved = token ? resolveToken(token) : null;
      if (!resolved) return noStore({ ok: false, error: "auth required" }, 401);
      if (!token.startsWith("utok_") || resolved.networkId || !isHumanToken(resolved.tokenId)) return noStore({ ok: false, error: "user_token_required" }, 403);
      const owned = db.get<{ network_id: string }>("SELECT network_id FROM network_members WHERE user_id = ?1 AND role = 'owner' ORDER BY joined_at ASC LIMIT 1", resolved.user.user_id);
      if (!owned && !isHubAdminCredential(resolved)) return noStore({ ok: false, error: "permission_denied" }, 403);
      if (url.pathname === "/api/local/tunnel/status" && req.method === "GET") return noStore(tunnelClient.getStatus());
      if (url.pathname === "/api/local/tunnel/enable" && req.method === "POST") {
        let body: Record<string, unknown> = {};
        try { const txt = await req.text(); if (txt.trim()) body = JSON.parse(txt); } catch { return noStore({ ok: false, error: "invalid JSON" }, 400); }
        const r = tunnelClient.enable({
          relay_url: typeof body.relay_url === "string" ? body.relay_url : undefined,
          requested_slug: typeof body.requested_slug === "string" ? body.requested_slug : undefined,
          relay_token: typeof body.relay_token === "string" ? body.relay_token : undefined,
        });
        return r.ok ? noStore(r.status) : noStore({ ok: false, error: r.error }, 400);
      }
      if (url.pathname === "/api/local/tunnel/disable" && req.method === "POST") return noStore(tunnelClient.disable());
      if (url.pathname === "/api/local/tunnel/rotate-slug" && req.method === "POST") return noStore(tunnelClient.rotateSlug());
      if (url.pathname === "/api/local/tunnel/pair-code" && req.method === "POST") {
        const st = tunnelClient.getStatus();
        if (!st.enabled || !st.slug) return noStore({ ok: false, error: "tunnel_not_enabled" }, 409);
        let body: Record<string, unknown> = {};
        try { const txt = await req.text(); if (txt.trim()) body = JSON.parse(txt); } catch { return noStore({ ok: false, error: "invalid JSON" }, 400); }
        const netId = owned?.network_id ?? db.get<{ network_id: string }>("SELECT network_id FROM network_members WHERE user_id = ?1 ORDER BY joined_at ASC LIMIT 1", resolved.user.user_id)?.network_id ?? "";
        if (!netId) return noStore({ ok: false, error: "network_not_found" }, 404);
        const issued = tunnelClient.pairStore.issue({ userId: resolved.user.user_id, username: resolved.user.username, displayName: resolved.user.display_name || resolved.user.username, networkId: netId, slug: st.slug, ttlSeconds: typeof body.ttl_seconds === "number" ? body.ttl_seconds : undefined });
        return issued.ok ? noStore(issued) : noStore({ ok: false, error: issued.error }, 400);
      }
      return noStore({ ok: false, error: "not_found" }, 404);
    }

    // ── V3: Auth endpoints (public) ──
    if (
      url.pathname === "/api/auth/providers"
      || url.pathname === "/api/auth/exchange"
      || /^\/api\/auth\/(github|feishu)\/(start|callback)$/.test(url.pathname)
      || url.pathname.startsWith("/api/auth/google/")
      || url.pathname.startsWith("/api/auth/phone/")
    ) {
      const extAuthRes = await externalAuthRouter.handle(req, url, server?.requestIP?.(req)?.address ?? null);
      if (extAuthRes) return withCors(req, extAuthRes);
    }

    if (url.pathname === "/api/auth/register" && req.method === "POST") {
      // 与登录同一口径（最后一跳 + COMMHUB_TRUSTED_PROXY_IPS）：原来取第一跳，客户端随便写就能换桶。
      const clientIP = getLoginClientIp(req, server?.requestIP?.(req)?.address ?? null);
      if (registrationClosed()) return withCors(req, Response.json({ ok: false, error: "registration_closed", message: "This Hub does not accept new sign-ups. Ask an admin for an invite." }, { status: 403 }));
      const cloudMode = isCloudMode();
      if (cloudMode) {
        const cloudRate = sharedCloudRegisterRateLimiter.check(clientIP);
        if (!cloudRate.allowed) {
          noteRegisterRateLimited(clientIP);
          return withCors(req, Response.json(
            { ok: false, error: "rate_limited", retry_after_ms: cloudRate.retryAfterMs },
            { status: 429, headers: { "Retry-After": String(Math.ceil(cloudRate.retryAfterMs / 1000)) } },
          ));
        }
      } else if (!checkRateLimit(clientIP, 30)) {
        noteRegisterRateLimited(clientIP);
        return withCors(req, Response.json({ ok: false, error: "too many requests, try again later" }, { status: 429 }));
      }
      try {
        const body = await req.json() as any;
        if (cloudMode) {
          const turnstile = await verifyCloudTurnstile({ body: body && typeof body === "object" ? body : {}, remoteIp: clientIP });
          if (!turnstile.ok) return withCors(req, Response.json({ ok: false, error: turnstile.error }, { status: turnstile.status }));
        }
        // Recheck after asynchronous body and Turnstile verification.
        if (registrationClosed()) return withCors(req, Response.json({ ok: false, error: "registration_closed" }, { status: 403 }));
        const pending = registrationMode() === "approval";
        const result = register(body.username, body.password, body.email, body.display_name, {
          client: { label: body.client_label, userAgent: req.headers.get("user-agent"), kind: body.client_kind },
          disableFirstUserAdmin: cloudMode, pending,
        });
        if (result.ok) logAudit(result.user!.user_id, body.username, "register", "user", result.user!.user_id);
        if (result.ok && pending && result.user?.role !== "admin") return withCors(req, Response.json({ ok: true, pending_approval: true, user: { ...result.user, status: "pending" } }));
        const payload = !result.ok && cloudMode ? normalizeCloudRegisterFailure(result.error) : result;
        return withCors(req, Response.json(payload, { status: result.ok ? 200 : 400 }));
      } catch (e: any) {
        return withCors(req, Response.json({ ok: false, error: e.message }, { status: 400 }));
      }
    }

    if (url.pathname === "/api/auth/login" && req.method === "POST") {
      const clientIP = getLoginClientIp(req, server?.requestIP?.(req)?.address ?? null);
      const auditIP = clientIP && clientIP !== "unknown" ? clientIP : undefined;
      const ipRate = sharedLoginIpRateLimiter.check(clientIP || "unknown");
      if (!ipRate.allowed) {
        logAudit(null, null, "login_rate_limited", "auth", undefined, clientIP, auditIP);
        noteLoginIpRateLimited(clientIP);
        return withCors(req, Response.json(
          { ok: false, error: "rate_limited", message: "Too many login attempts. Try again later.", retry_after_ms: ipRate.retryAfterMs },
          { status: 429, headers: { "Retry-After": String(Math.ceil((ipRate.retryAfterMs ?? 1000) / 1000)) } }
        ));
      }
      try {
        const body = await req.json() as any;
        const lock = sharedLoginFailureLockout.check(body.username, Date.now(), clientIP);
        if (lock.locked) {
          logAudit(null, body.username, "login_locked", "auth", undefined, `retry_after_ms=${lock.retryAfterMs ?? 0}`, auditIP);
          noteLoginLocked(body.username);
          return withCors(req, Response.json(
            { ok: false, error: "login_locked", message: "Too many failed login attempts. Try again later.", retry_after_ms: lock.retryAfterMs },
            { status: 429, headers: { "Retry-After": String(Math.ceil((lock.retryAfterMs ?? 1000) / 1000)) } }
          ));
        }
        const result = login(body.username, body.password, { label: body.client_label, userAgent: req.headers.get("user-agent"), kind: body.client_kind });
        if (result.ok) {
          sharedLoginFailureLockout.recordSuccess(body.username, clientIP);
          logAudit(result.user!.user_id, body.username, "login", "user", result.user!.user_id, undefined, auditIP);
        } else {
          const failure = sharedLoginFailureLockout.recordFailure(body.username, Date.now(), clientIP);
          if (failure.locked) {
            const safeUsername = String(body.username ?? "").replace(/[\r\n\t]/g, " ").slice(0, 80);
            console.warn(`[auth] login locked for username=${safeUsername} ip=${clientIP} failures=${failure.failures} retry_after_ms=${failure.lockMs}`);
          }
          logAudit(null, body.username, "login_failed", "user", undefined, "invalid credentials", auditIP);
        }
        return withCors(req, Response.json(result, { status: result.ok ? 200 : 401 }));
      } catch (e: any) {
        return withCors(req, Response.json({ ok: false, error: e.message }, { status: 400 }));
      }
    }

    if (url.pathname === "/api/auth/me" && req.method === "GET") {
      const token = req.headers.get("Authorization")?.replace("Bearer ", "") || url.searchParams.get("token");
      if (!token) return withCors(req, Response.json({ ok: false, error: "token required" }, { status: 401 }));
      const resolved = resolveToken(token);
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "invalid token", ...(tokenRejection(token) ?? {}) }, { status: 401 }));
      // 节点令牌:user 仍是签发它的用户(旧 agent-node 靠它打日志),但只列它绑定的那个网络,
      // 并用 credential 说清楚这是一个节点身份 —— user.role 不是这个调用者的权限。
      const allNetworks = getUserAllNetworks(resolved.user.user_id);
      // RFC-040:managed_department_ids = 我负责的部门 + 全部下级(空 = 不是负责人;viewer 恒空;节点令牌不是人,恒空)。
      const networks = (resolved.networkId ? allNetworks.filter((n: any) => n.network_id === resolved.networkId) : allNetworks)
        .map((n: any) => ({ ...n, managed_department_ids: resolved.networkId ? [] : managedDepartmentIds(n.network_id, resolved.user.user_id) }));
      const nodeCaller = resolved.networkId && resolved.tokenId ? resolveNodeCaller(resolved.tokenId) : null;
      const credential = resolved.networkId
        ? { kind: "node", network_id: resolved.networkId, node_alias: nodeCaller?.ok ? nodeCaller.alias : null, acts_as_owner: false }
        : { kind: "user" };
      const show_model_info = getUserShowModelInfo(resolved.user.user_id);
      const default_network_id = resolveDefaultNetworkId(networks, resolved.networkId);
      // A user token remains unbound. Only advertise a current team for an
      // unambiguous landing, never guess between multiple shared memberships.
      const current_network = resolved.networkId ?? (
        networks[0]?.member_role !== "owner" && networks.filter(n => n.member_role !== "owner").length === 1
          ? default_network_id : null
      );
      const rawCloudQuota = isTenantQuotasEnabled() && default_network_id
        ? getNetworkCloudQuotaSummary(db, default_network_id)
        : null;
      const cloud_quota = rawCloudQuota
        ? (isHubAdminCredential(resolved) ? rawCloudQuota : { ...rawCloudQuota, freeze_reason: null })
        : undefined;
      // Unscoped requests retain the global profile contract. Only a membership
      // of the authenticated account can supply a network nickname.
      const scope = resolved.networkId ?? url.searchParams.get("network_id");
      const user = scope && networks.some(n => n.network_id === scope)
        ? { ...resolved.user, display_name: scopedProfileName(scope, resolved.user.user_id, resolved.user.display_name) }
        : resolved.user;
      return withCors(req, Response.json({ ok: true, user, networks, current_network, default_network_id, credential, show_model_info, ...(cloud_quota ? { cloud_quota } : {}) }));
    }

    // #6655 (parent #6653 PR2) — Human user preferences (default show_model_info: true).
    if (url.pathname === "/api/auth/preferences" && (req.method === "GET" || req.method === "PUT")) {
      const noStore = { "Cache-Control": "no-store", Pragma: "no-cache" };
      const token = req.headers.get("Authorization")?.replace("Bearer ", "");
      if (!token) return withCors(req, Response.json({ ok: false, error: "token required" }, { status: 401, headers: noStore }));
      const resolved = resolveToken(token);
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "invalid token", ...(tokenRejection(token) ?? {}) }, { status: 401, headers: noStore }));
      if (isNodeCredential(resolved)) return userTokenRequired(req);
      if (req.method === "GET") {
        const prefs = getUserPreferences(resolved.user.user_id);
        return withCors(req, Response.json({ ok: true, ...prefs }, { headers: noStore }));
      }
      let body: unknown;
      try { body = await req.json(); } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400, headers: noStore }));
      }
      if (
        !body || typeof body !== "object" || Array.isArray(body)
        || !Object.hasOwn(body, "show_model_info")
        || typeof (body as { show_model_info: unknown }).show_model_info !== "boolean"
        || Object.keys(body).some((k) => k !== "show_model_info")
      ) {
        return withCors(req, Response.json({
          ok: false,
          error: "invalid_preferences_body",
          reason: "expected { show_model_info: boolean }",
        }, { status: 400, headers: noStore }));
      }
      const nextShow = (body as { show_model_info: boolean }).show_model_info;
      const updated = setUserPreferences(resolved.user.user_id, { show_model_info: nextShow });
      logAudit(
        resolved.user.user_id,
        resolved.user.username,
        "user_preferences.update",
        "user",
        resolved.user.user_id,
        JSON.stringify({ show_model_info: nextShow }),
        getClientIP(req, server),
      );
      return withCors(req, Response.json({ ok: true, ...updated }, { headers: noStore }));
    }

    // Separate route: older Hubs must return unsupported, not silently ignore
    // avatar_url in their existing profile PUT and pretend that it was saved.
    if (url.pathname === "/api/auth/me/avatar" && req.method === "PUT") {
      const token = req.headers.get("Authorization")?.replace("Bearer ", "");
      if (!token) return withCors(req, Response.json({ ok: false, error: "token required" }, { status: 401 }));
      const resolved = resolveToken(token);
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "invalid token", ...(tokenRejection(token) ?? {}) }, { status: 401 }));
      if (isNodeCredential(resolved)) return userTokenRequired(req);
      let body: unknown;
      try { body = await req.json(); } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 }));
      }
      if (!body || typeof body !== "object" || Array.isArray(body)
          || !Object.hasOwn(body, "avatar_url")
          || Object.keys(body).some((key) => key !== "avatar_url")) {
        return withCors(req, Response.json({ ok: false, error: "invalid_avatar_body", reason: "expected only avatar_url (string or null)" }, { status: 400 }));
      }
      const avatar = validateAvatarUrl((body as { avatar_url: unknown }).avatar_url);
      if (!avatar.ok) return withCors(req, Response.json({ ok: false, error: "invalid_avatar_url", reason: avatar.reason }, { status: 400 }));
      // No supplied target ID/alias; user identity comes exclusively from auth.
      // 清空或换成另一张（池/外链）时，旧托管行必须同一事务撤销：否则「清空后旧 URL 仍可读」。
      db.transaction(() => {
        db.run("UPDATE users SET avatar_url = ?1, updated_at = datetime('now') WHERE user_id = ?2", [avatar.value, resolved.user.user_id]);
        const keepsUploaded = typeof avatar.value === "string" && /^\/api\/users\/[^/]+\/avatar\/[A-Za-z0-9_-]{1,128}\.png$/.test(avatar.value);
        if (!keepsUploaded) db.run("DELETE FROM user_avatar_uploads WHERE user_id = ?1", [resolved.user.user_id]);
      });
      return withCors(req, Response.json({ ok: true, user_id: resolved.user.user_id, avatar_url: avatar.value }));
    }

    // ── 账号头像上传（Hub 托管，非普通附件）──
    //
    // 契约（通信Mac马 交付单）：用户令牌 + multipart 仅一个 `file` 字段；PNG、
    // 最长边 ≤512、≤8 MiB；服务端独立复核后原子覆盖本人头像；URL 由 Hub 发。
    // 读取走 GET /api/users/:id/avatar/:version.png，按**人类资料可见性**判读
    // （本人或共享网络的合法成员），不借用 /api/files 的附件 ACL。
    if (url.pathname === "/api/auth/me/avatar/upload" && req.method === "POST") {
      // pre-drain 拒绝统一关闭连接：keepalive 上残留的 multipart 未读字节会把
      // 下一个请求读成垃圾（与 /api/upload 的 earlyReject 同一理由）。
      const earlyReject = (res: Response): Response => uploadEarlyReject(req, res);
      const token = req.headers.get("Authorization")?.replace("Bearer ", "");
      if (!token) return earlyReject(Response.json({ ok: false, error: "token required" }, { status: 401 }));
      const resolved = resolveToken(token);
      if (!resolved) return earlyReject(Response.json({ ok: false, error: "invalid token", ...(tokenRejection(token) ?? {}) }, { status: 401 }));
      // 节点令牌代表机器，不是这个人：头像只能由本人用用户令牌写。
      if (isNodeCredential(resolved)) return earlyReject(userTokenRequired(req));

      // 解析 multipart **之前**先限流：否则一个被限流的调用方仍能让 Hub 读满 8 MiB。
      const authCtx = resolveRequestAuth(req);
      const rateKey = authCtx?.tokenId ?? `ip:${getClientIP(req, server)}`;
      const rate = sharedUploadRateLimiter.check(rateKey);
      if (!rate.allowed) {
        const headers = uploadRateLimitHeaders(rate);
        return earlyReject(new Response(
          JSON.stringify({ ok: false, error: "rate_limited", message: "Upload rate limit exceeded (60/hour). Try again later.", retry_after_ms: rate.retryAfterMs }),
          { status: 429, headers: { ...headers, "Content-Type": "application/json; charset=utf-8" } },
        ));
      }

      if (!isMultipart(req.headers.get("content-type"))) {
        return earlyReject(Response.json({ ok: false, error: "multipart_required" }, { status: 415 }));
      }
      const declared = Number(req.headers.get("content-length") ?? NaN);
      // 多留 1 MiB 给 multipart 信封；真正的二进制上限在解析后按 MAX_AVATAR_BYTES 再判一次。
      if (Number.isFinite(declared) && declared > MAX_AVATAR_BYTES + 1024 * 1024) {
        return earlyReject(Response.json({ ok: false, error: "too_large" }, { status: 413 }));
      }
      let form: FormData;
      try { form = await req.formData(); } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_multipart" }, { status: 400 }));
      }
      const fields = [...form.keys()];
      const file = form.get(AVATAR_FIELD);
      if (fields.length !== 1 || fields[0] !== AVATAR_FIELD || !(file instanceof File)) {
        return withCors(req, Response.json({ ok: false, error: "invalid_avatar_body", reason: "expected exactly one `file` part" }, { status: 400 }));
      }
      if (file.size > MAX_AVATAR_BYTES) return withCors(req, Response.json({ ok: false, error: "too_large" }, { status: 413 }));
      // #2054 —— Hub-wide 总容量上界：公开注册可无限建账号，per-user 单条上限挡不住
      // 「轮换账号把主库撑大」。这里在**写入前**用当前总量 + 本次大小判一次；
      // 已存在的其他用户头像绝不删除（不回收别人的数据），只拒绝本次上传。
      const storedBytes = db.get<{ total: number }>("SELECT COALESCE(SUM(bytes), 0) AS total FROM user_avatar_uploads")?.total ?? 0;
      const ownBytes = db.get<{ bytes: number }>("SELECT bytes FROM user_avatar_uploads WHERE user_id = ?1", [resolved.user.user_id])?.bytes ?? 0;
      if (storedBytes - ownBytes + file.size > MAX_AVATAR_STORAGE_BYTES) {
        return withCors(req, Response.json({ ok: false, error: "avatar_storage_full" }, { status: 503 }));
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const check = inspectAvatarImage(bytes);
      if (!check.ok) return withCors(req, Response.json({ ok: false, error: "invalid_image", reason: check.reason }, { status: 400 }));
      const version = crypto.randomUUID().replace(/-/g, "");
      const url = avatarUrl(resolved.user.user_id, version);
      // 头像表与用户资料必须在同一事务里落地：否则会出现「上传成功但资料页还是旧头像」，
      // 或反过来点了清空却仍能读到旧字节。
      db.transaction(() => {
        db.run(
          `INSERT INTO user_avatar_uploads (user_id, version, png, bytes, width, height, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, datetime('now'))
           ON CONFLICT(user_id) DO UPDATE SET
             version = excluded.version, png = excluded.png, bytes = excluded.bytes,
             width = excluded.width, height = excluded.height, updated_at = excluded.updated_at`,
          [resolved.user.user_id, version, bytes, bytes.byteLength, check.width, check.height],
        );
        db.run("UPDATE users SET avatar_url = ?1, updated_at = datetime('now') WHERE user_id = ?2", [url, resolved.user.user_id]);
      });
      // 回读用户资料行，确认读取面能看到这张新头像（而不是只信内存里的变量）。
      const persisted = db.get<{ avatar_url: string | null }>("SELECT avatar_url FROM users WHERE user_id = ?1", [resolved.user.user_id]);
      if (persisted?.avatar_url !== url) {
        return withCors(req, Response.json({ ok: false, error: "avatar_persist_failed" }, { status: 500 }));
      }
      return withCors(req, Response.json({ ok: true, user_id: resolved.user.user_id, avatar_url: url }));
    }

    // GET /api/users/:user_id/avatar/:version.png —— Bearer 用户令牌鉴权。
    // 可见性 = 本人，或与调用者共享至少一个网络的合法人类成员；节点令牌不是「人」。
    // 不可见与不存在都回 404：不让人用状态码探测别人的账号是否存在。
    const userAvatarMatch = url.pathname.match(/^\/api\/users\/([^/]+)\/avatar\/([^/]+)\.png$/);
    if (userAvatarMatch && req.method === "GET") {
      const [, rawUserId, rawVersion] = userAvatarMatch;
      let targetUserId: string;
      try { targetUserId = decodeURIComponent(rawUserId); } catch {
        return withCors(req, Response.json({ ok: false, error: "not_found" }, { status: 404 }));
      }
      if (!isValidAvatarVersion(rawVersion)) return withCors(req, Response.json({ ok: false, error: "not_found" }, { status: 404 }));
      const token = req.headers.get("Authorization")?.replace("Bearer ", "");
      if (!token) return withCors(req, Response.json({ ok: false, error: "token required" }, { status: 401 }));
      const resolved = resolveToken(token);
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "invalid token", ...(tokenRejection(token) ?? {}) }, { status: 401 }));
      if (isNodeCredential(resolved)) return userTokenRequired(req);
      const callerId = resolved.user.user_id;
      if (callerId !== targetUserId) {
        // live membership：网络必须仍然存在（删除网络只留下 network_members 残行时不算共享）。
        const shared = db.get<{ ok: number }>(
          `SELECT 1 AS ok FROM network_members me
             JOIN networks n ON n.network_id = me.network_id
             JOIN network_members them ON them.network_id = me.network_id
            WHERE me.user_id = ?1 AND them.user_id = ?2 LIMIT 1`,
          [callerId, targetUserId],
        );
        if (!shared) return withCors(req, Response.json({ ok: false, error: "not_found" }, { status: 404 }));
      }
      // 只服务「当前」头像：清空/替换后旧 version 立即失效，即使行还没被删。
      const current = db.get<{ avatar_url: string | null }>(
        "SELECT avatar_url FROM users WHERE user_id = ?1", [targetUserId],
      );
      if (!current || current.avatar_url !== avatarUrl(targetUserId, rawVersion)) {
        return withCors(req, Response.json({ ok: false, error: "not_found" }, { status: 404 }));
      }
      const row = db.get<{ png: Uint8Array }>(
        "SELECT png FROM user_avatar_uploads WHERE user_id = ?1 AND version = ?2",
        [targetUserId, rawVersion],
      );
      if (!row) return withCors(req, Response.json({ ok: false, error: "not_found" }, { status: 404 }));
      return withCors(req, new Response(Buffer.from(row.png), {
        status: 200,
        headers: {
          "Content-Type": "image/png",
          // 头像随账号更新，不能让中间层缓存住旧的那张；也不做重定向。
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        },
      }));
    }

    if (url.pathname === "/api/auth/me" && req.method === "PUT") {
      const token = req.headers.get("Authorization")?.replace("Bearer ", "");
      if (!token) return withCors(req, Response.json({ ok: false, error: "token required" }, { status: 401 }));
      const resolved = resolveToken(token);
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "invalid token", ...(tokenRejection(token) ?? {}) }, { status: 401 }));
      if (isNodeCredential(resolved)) return userTokenRequired(req);
      try {
        const body = await req.json() as any;
        const updates: string[] = [];
        const params: any[] = [];
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 }));
        }
        if ("display_name" in body) {
          const name = validateHumanDisplayName(body.display_name);
          if (!name.ok) return withCors(req, Response.json({ ok: false, error: "invalid_display_name", reason: name.reason }, { status: 400 }));
          updates.push("display_name = ?1");
          params.push(name.value);
        }
        if (body.email) { updates.push(`email = ?${params.length + 1}`); params.push(body.email); }
        if (updates.length > 0) {
          updates.push(`updated_at = datetime('now')`);
          params.push(resolved.user.user_id);
          db.run(`UPDATE users SET ${updates.join(", ")} WHERE user_id = ?${params.length}`, params);
        }
        // Re-fetch
        const user = db.get<any>("SELECT user_id, username, display_name, avatar_url, email, role FROM users WHERE user_id = ?1", resolved.user.user_id);
        return withCors(req, Response.json({ ok: true, user }));
      } catch (e: any) {
        return withCors(req, Response.json({ ok: false, error: e.message }, { status: 400 }));
      }
    }

    if (url.pathname === "/api/auth/password" && req.method === "POST") {
      const token = req.headers.get("Authorization")?.replace("Bearer ", "");
      if (!token) return withCors(req, Response.json({ ok: false, error: "token required" }, { status: 401 }));
      const resolved = resolveToken(token);
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "invalid token", ...(tokenRejection(token) ?? {}) }, { status: 401 }));
      if (isNodeCredential(resolved)) return userTokenRequired(req);
      try {
        const body = await req.json() as any;
        // #711 不带 keep_cli_tokens 的请求(旧 app、dashboard 代理)= 改密码前的行为:撤销全部不绑网络的令牌。
        // keep_cli_tokens 必须是布尔 true 才保留命令行 / 脚本令牌。
        const meta = resolved.tokenId ? getUserTokenMeta(resolved.user.user_id, resolved.tokenId) : null;
        const result = changePassword(resolved.user.user_id, body.old_password, body.new_password, resolved.tokenId, { keepCliTokens: body.keep_cli_tokens === true, revokeNetworkTokens: body.revoke_network_tokens === true });
        if (result.ok) {
          // 换发的新令牌沿用当前这条的种类和设备标识:anet passwd 换完仍是命令行令牌。
          const issued = issueUserToken(resolved.user.user_id, "password-change", { kind: meta?.kind, clientLabel: meta?.client_label, userAgent: meta?.user_agent });
          if (resolved.tokenId) revokeToken(resolved.user.user_id, resolved.tokenId);
          logAudit(resolved.user.user_id, resolved.user.username, "password_changed", "user", resolved.user.user_id);
          return withCors(req, Response.json({ ...result, token: issued.token, token_id: issued.token_id }));
        }
        return withCors(req, Response.json(result, { status: 400 }));
      } catch (e: any) {
        return withCors(req, Response.json({ ok: false, error: e.message }, { status: 400 }));
      }
    }

    // ── V3.13: Create network token for a node ──
    if (url.pathname === "/api/auth/node-token" && req.method === "POST") {
      const token = req.headers.get("Authorization")?.replace("Bearer ", "");
      if (!token) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      const resolved = resolveToken(token);
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "invalid token", ...(tokenRejection(token) ?? {}) }, { status: 401 }));
      if (isNodeCredential(resolved)) return userTokenRequired(req);
      try {
        const body = await req.json() as any;
        if (!body.network_id || !body.node_name) return withCors(req, Response.json({ ok: false, error: "network_id and node_name required" }, { status: 400 }));
        const result = createNetworkTokenForNode(resolved.user.user_id, body.network_id, body.node_name, body.node_id);
        if (result.ok) logAudit(resolved.user.user_id, resolved.user.username, "node_token_created", "network", body.network_id, body.node_name);
        const status = result.ok ? 200 : (result.error === "quota_exceeded" || result.error === "network_frozen" ? 403 : 400);
        return withCors(req, Response.json(result, { status }));
      } catch (e: any) {
        return withCors(req, Response.json({ ok: false, error: e.message }, { status: 400 }));
      }
    }

    // ── #84: node rename 2PC — Server surface (RFC-010 §4) ──
    // The CLI orchestrates the 2PC; these endpoints are the Server steps:
    // prepare = PHASE 1 P3, commit = PHASE 2 C1, abort = PHASE 1 rollback.
    if (url.pathname === "/api/node-rename/prepare" && req.method === "POST") {
      const token = req.headers.get("Authorization")?.replace("Bearer ", "");
      if (!token) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      const resolved = resolveToken(token);
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "invalid token", ...(tokenRejection(token) ?? {}) }, { status: 401 }));
      try {
        const body = await req.json() as any;
        if (!body.network_id || !body.old_alias || !body.new_alias) {
          return withCors(req, Response.json({ ok: false, error: "network_id, old_alias, new_alias required" }, { status: 400 }));
        }
        if (!nodeMayRename(resolved, body.network_id, body.old_alias)) return userTokenRequired(req);
        const result = prepareRename(resolved.user.user_id, body.network_id, body.old_alias, body.new_alias);
        if (result.ok) logAudit(resolved.user.user_id, resolved.user.username, "node_rename_prepared", "node", body.old_alias, body.new_alias);
        return withCors(req, Response.json(result, { status: result.ok || result.code === "node_local_only" ? 200 : 400 }));
      } catch (e: any) {
        return withCors(req, Response.json({ ok: false, error: e.message }, { status: 400 }));
      }
    }

    if (url.pathname === "/api/node-rename/commit" && req.method === "POST") {
      const token = req.headers.get("Authorization")?.replace("Bearer ", "");
      if (!token) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      const resolved = resolveToken(token);
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "invalid token", ...(tokenRejection(token) ?? {}) }, { status: 401 }));
      try {
        const body = await req.json() as any;
        if (!body.txn_id) return withCors(req, Response.json({ ok: false, error: "txn_id required" }, { status: 400 }));
        if (!nodeMayRenameTxn(resolved, body.txn_id)) return userTokenRequired(req);
        const result = commitRename(resolved.user.user_id, body.txn_id);
        if (result.ok) logAudit(resolved.user.user_id, resolved.user.username, "node_rename_committed", "node", body.txn_id);
        return withCors(req, Response.json(result, { status: result.ok ? 200 : 400 }));
      } catch (e: any) {
        return withCors(req, Response.json({ ok: false, error: e.message }, { status: 400 }));
      }
    }

    if (url.pathname === "/api/node-rename/abort" && req.method === "POST") {
      const token = req.headers.get("Authorization")?.replace("Bearer ", "");
      if (!token) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      const resolved = resolveToken(token);
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "invalid token", ...(tokenRejection(token) ?? {}) }, { status: 401 }));
      try {
        const body = await req.json() as any;
        if (!body.txn_id) return withCors(req, Response.json({ ok: false, error: "txn_id required" }, { status: 400 }));
        if (!nodeMayRenameTxn(resolved, body.txn_id)) return userTokenRequired(req);
        const result = abortRename(resolved.user.user_id, body.txn_id);
        if (result.ok) logAudit(resolved.user.user_id, resolved.user.username, "node_rename_aborted", "node", body.txn_id);
        return withCors(req, Response.json(result, { status: result.ok ? 200 : 400 }));
      } catch (e: any) {
        return withCors(req, Response.json({ ok: false, error: e.message }, { status: 400 }));
      }
    }

    // ── V3: Token management ──
    if (url.pathname === "/api/auth/tokens" && req.method === "GET") {
      const token = req.headers.get("Authorization")?.replace("Bearer ", "");
      if (!token) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      const resolved = resolveToken(token);
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "invalid token", ...(tokenRejection(token) ?? {}) }, { status: 401 }));
      if (isNodeCredential(resolved)) return userTokenRequired(req);
      const tokens = listTokens(resolved.user.user_id);
      return withCors(req, Response.json({ ok: true, tokens }));
    }

    if (url.pathname === "/api/auth/tokens" && req.method === "POST") {
      const token = req.headers.get("Authorization")?.replace("Bearer ", "");
      if (!token) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      const resolved = resolveToken(token);
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "invalid token", ...(tokenRejection(token) ?? {}) }, { status: 401 }));
      if (isNodeCredential(resolved)) return userTokenRequired(req);
      try {
        const body = await req.json() as any;
        const result = createToken(resolved.user.user_id, body.name || "api-token", body.network_id);
        if (result.ok) logAudit(resolved.user.user_id, resolved.user.username, "token_created", "token", result.token_id);
        return withCors(req, Response.json(result));
      } catch (e: any) {
        return withCors(req, Response.json({ ok: false, error: e.message }, { status: 400 }));
      }
    }

    const tokenDeleteMatch = url.pathname.match(/^\/api\/auth\/tokens\/([^/]+)$/);
    if (tokenDeleteMatch && req.method === "DELETE") {
      const token = req.headers.get("Authorization")?.replace("Bearer ", "");
      if (!token) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      const resolved = resolveToken(token);
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "invalid token", ...(tokenRejection(token) ?? {}) }, { status: 401 }));
      if (isNodeCredential(resolved)) return userTokenRequired(req);
      const result = revokeToken(resolved.user.user_id, tokenDeleteMatch[1]);
      if (result.ok) logAudit(resolved.user.user_id, resolved.user.username, "token_revoked", "token", tokenDeleteMatch[1]);
      return withCors(req, Response.json(result, { status: result.ok ? 200 : 404 }));
    }

    // ── 登录设备:列出 / 撤销我的登录会话(见 auth.ts「登录会话令牌」) ──
    // 只接受用户令牌:节点令牌不是一次登录,也不能替签发它的人管账号(同 #2086)。
    if (url.pathname === "/api/auth/sessions" && req.method === "GET") {
      const token = requestToken(req, { allowQueryToken: false });
      if (!token) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      const resolved = resolveToken(token);
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "invalid token", ...(tokenRejection(token) ?? {}) }, { status: 401 }));
      if (isNodeCredential(resolved)) return userTokenRequired(req);
      const sessions = listSessions(resolved.user.user_id, resolved.tokenId);
      return withCors(req, Response.json({ ok: true, sessions, current_token_id: resolved.tokenId, idle_timeout_days: sessionIdleDays() }));
    }

    if (url.pathname === "/api/auth/sessions/revoke-others" && req.method === "POST") {
      const token = requestToken(req, { allowQueryToken: false });
      if (!token) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      const resolved = resolveToken(token);
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "invalid token", ...(tokenRejection(token) ?? {}) }, { status: 401 }));
      if (isNodeCredential(resolved)) return userTokenRequired(req);
      // 当前令牌必须是一次登录会话,否则「保留当前这个」无从说起(API 令牌调用会把所有会话都撤掉)。
      const current = resolved.tokenId ? listSessions(resolved.user.user_id, resolved.tokenId).find((x) => x.is_current) : undefined;
      if (!current) return withCors(req, Response.json({ ok: false, error: "session_token_required", message: "call this with a login session token" }, { status: 403 }));
      const revoked = revokeOtherSessions(resolved.user.user_id, current.token_id);
      logAudit(resolved.user.user_id, resolved.user.username, "sessions_revoked_others", "token", current.token_id, `revoked=${revoked}`);
      return withCors(req, Response.json({ ok: true, revoked, kept_token_id: current.token_id }));
    }

    const sessionDeleteMatch = url.pathname.match(/^\/api\/auth\/sessions\/([^/]+)$/);
    if (sessionDeleteMatch && req.method === "DELETE") {
      const token = requestToken(req, { allowQueryToken: false });
      if (!token) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      const resolved = resolveToken(token);
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "invalid token", ...(tokenRejection(token) ?? {}) }, { status: 401 }));
      if (isNodeCredential(resolved)) return userTokenRequired(req);
      const targetId = decodeURIComponent(sessionDeleteMatch[1]);
      const result = revokeSession(resolved.user.user_id, targetId);
      const self = targetId === resolved.tokenId;
      if (result.ok) logAudit(resolved.user.user_id, resolved.user.username, "session_revoked", "token", targetId, self ? "self (logout)" : undefined);
      return withCors(req, Response.json({ ...result, ...(result.ok ? { was_current: self } : {}) }, { status: result.ok ? 200 : 404 }));
    }

    // ── V3: Network management ──
    if (url.pathname === "/api/networks" && req.method === "GET") {
      const token = req.headers.get("Authorization")?.replace("Bearer ", "") || url.searchParams.get("token");
      if (!token) return withCors(req, Response.json({ ok: false, error: "token required" }, { status: 401 }));
      const resolved = resolveToken(token);
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "invalid token", ...(tokenRejection(token) ?? {}) }, { status: 401 }));
      // V3.13: ntok_ can only see its bound network; utok_ sees all member networks
      if (resolved.networkId) {
        // ntok_ — only return the bound network
        const net = db.get<any>(`SELECT ${NETWORK_REST_SELECT} FROM networks WHERE network_id = ?1`, resolved.networkId);
        return withCors(req, Response.json({ ok: true, networks: net ? [withNetworkNameAlias(net)] : [] }));
      }
      // Global Hub admins have cross-network authority throughout the REST
      // surface, so limiting this discovery endpoint to their membership rows
      // made otherwise-authorized networks impossible to select (#94). Keep
      // ordinary utok_ callers membership-scoped; ntok_ returned above stays
      // bound to exactly one network.
      const networks = resolved.user.role === "admin"
        ? db.all<any>(
            `SELECT ${NETWORK_REST_SELECT},
                    COALESCE((SELECT nm.role FROM network_members nm
                              WHERE nm.network_id = networks.network_id
                                AND nm.user_id = ?1), 'admin') AS member_role
             FROM networks ORDER BY created_at`,
            resolved.user.user_id,
          )
        : getUserAllNetworks(resolved.user.user_id);
      const visibleNetworks = networks.map(withNetworkNameAlias);
      return withCors(req, Response.json({ ok: true, networks: visibleNetworks }));
    }

    if (url.pathname === "/api/networks" && req.method === "POST") {
      const token = req.headers.get("Authorization")?.replace("Bearer ", "") || url.searchParams.get("token");
      if (!token) return withCors(req, Response.json({ ok: false, error: "token required" }, { status: 401 }));
      const resolved = resolveToken(token);
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "invalid token", ...(tokenRejection(token) ?? {}) }, { status: 401 }));
      if (isNodeCredential(resolved)) return userTokenRequired(req);
      try {
        const body = await req.json() as any;
        const result = createNetwork(resolved.user.user_id, body.name, body.description);
        const status = result.ok ? 200 : (result.error === "quota_exceeded" || result.error === "network_frozen" ? 403 : 400);
        return withCors(req, Response.json(result, { status }));
      } catch (e: any) {
        return withCors(req, Response.json({ ok: false, error: e.message }, { status: 400 }));
      }
    }

    // ── Agent 分组(RFC-038 §8):owner/admin/Hub 管理员管理;组授权动态生效 ──
    // GET/POST /api/networks/:id/agent-groups · PATCH/DELETE …/:gid · PUT …/:gid/members {node_ids}
    // #993 — network-scoped rules text (first slice: storage + CAS write + audit).
    // Inheritance (Hub → Daemon → node) is deliberately NOT here: it needs its own
    // precedence/conflict decision, and shipping storage first keeps that reviewable.
    const networkRulesMatch = url.pathname.match(/^\/api\/networks\/([^/]+)\/rules$/);
    if (networkRulesMatch) {
      const token = requestToken(req, { allowQueryToken: false });
      const resolved = token ? resolveToken(token) : null;
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      const netId = decodeURIComponent(networkRulesMatch[1]);
      const hubAdmin = resolved.user.role === "admin";
      const role = resolvedCallerNetworkRole(resolved, netId);
      ensureNetworkRulesOnce(db);
      if (req.method === "GET") {
        // A node token resolves to the human who created it, which may be a hub
        // admin — that must not turn a node into a reader of *every* network's
        // rules. A node token is confined to its own network.
        if (resolved.networkId && resolved.networkId !== netId) {
          return withCors(req, Response.json({ ok: false, error: "not_a_member" }, { status: 403 }));
        }
        // Reading is for anyone in the network: the rules are what the nodes obey.
        if (!hubAdmin && !role) return withCors(req, Response.json({ ok: false, error: "not_a_member" }, { status: 403 }));
        return withCors(req, Response.json({ ok: true, rules: readNetworkRules(db, netId) }));
      }
      if (req.method === "PUT") {
        // Writing changes what every node in the network would inherit.
        if (resolved.networkId) return withCors(req, Response.json({ ok: false, error: "user_token_required" }, { status: 403 }));
        if (!hubAdmin && role !== "owner" && role !== "admin") {
          return withCors(req, Response.json({ ok: false, error: "owner/admin required" }, { status: 403 }));
        }
        let body: any = null;
        try { body = await req.json(); } catch { body = null; }
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 }));
        }
        const result = writeNetworkRules(db, netId, body.content, body.expected_revision, {
          user_id: resolved.user.user_id,
          username: resolved.user.username ?? null,
        });
        if (!result.ok) return withCors(req, Response.json({ ok: false, error: result.error }, { status: result.status }));
        // An idempotent save (same bytes) changes nothing, so it must not invent an
        // audit entry that says the rules were updated.
        if (result.changed) {
          logAudit(resolved.user.user_id, resolved.user.username ?? null, "network_rules_updated", "network_rules", netId,
            JSON.stringify({ revision: result.rules.revision, bytes: Buffer.byteLength(result.rules.content, "utf8") }), undefined, netId);
        }
        return withCors(req, Response.json({ ok: true, changed: result.changed, rules: result.rules }));
      }
      return withCors(req, Response.json({ ok: false, error: "method_not_allowed" }, { status: 405 }));
    }

    const groupsMatch = url.pathname.match(/^\/api\/networks\/([^/]+)\/agent-groups(?:\/([^/]+)(\/members)?)?$/);
    if (groupsMatch) {
      const token = requestToken(req, { allowQueryToken: false });
      const resolved = token ? resolveToken(token) : null;
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      // 组是人的管理对象,节点令牌不能碰。
      if (resolved.networkId) return withCors(req, Response.json({ ok: false, error: "user_token_required" }, { status: 403 }));
      const netId = decodeURIComponent(groupsMatch[1]);
      const groupId = groupsMatch[2] ? decodeURIComponent(groupsMatch[2]) : null;
      const membersPath = !!groupsMatch[3];
      const hubAdmin = resolved.user.role === "admin";
      const callerRole = resolvedCallerNetworkRole(resolved, netId);
      // 受限成员(以及普通成员)看不到组列表:他们只需要看到最终能访问的 Agent。
      if (!hubAdmin && callerRole !== "owner" && callerRole !== "admin") {
        return withCors(req, Response.json({ ok: false, error: "owner/admin required" }, { status: 403 }));
      }
      const actor = resolved.user;
      const readBody = async (): Promise<any | null> => {
        try { const b = await req.json(); return b && typeof b === "object" && !Array.isArray(b) ? b : null; } catch { return null; }
      };
      const kick = (userIds: string[]) => { for (const uid of userIds) closeUserStreamsInNetwork(netId, uid); };
      if (!groupId && req.method === "GET") {
        return withCors(req, Response.json({ ok: true, network_id: netId, groups: listAgentGroups(netId) }));
      }
      if (!groupId && req.method === "POST") {
        const body = await readBody();
        if (!body) return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 }));
        const r = createAgentGroup({ networkId: netId, name: body.name, description: body.description, nodeIds: body.node_ids, actorUserId: actor.user_id });
        if (!r.ok) return withCors(req, Response.json({ ok: false, error: r.error, ...(r.detail ? { detail: r.detail } : {}) }, { status: r.status }));
        logAudit(actor.user_id, actor.username, "agent_group_created", "agent_group", r.group.group_id,
          JSON.stringify({ name: r.group.name, node_ids: r.group.node_ids }).slice(0, 4000), undefined, netId);
        return withCors(req, Response.json({ ok: true, group: r.group }));
      }
      if (groupId && !membersPath && req.method === "PATCH") {
        const body = await readBody();
        if (!body) return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 }));
        const r = updateAgentGroup({ networkId: netId, groupId, name: body.name, description: body.description });
        if (!r.ok) return withCors(req, Response.json({ ok: false, error: r.error, ...(r.detail ? { detail: r.detail } : {}) }, { status: r.status }));
        logAudit(actor.user_id, actor.username, "agent_group_renamed", "agent_group", groupId, JSON.stringify({ name: r.group.name }), undefined, netId);
        return withCors(req, Response.json({ ok: true, group: r.group }));
      }
      if (groupId && membersPath && req.method === "PUT") {
        const body = await readBody();
        if (!body) return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 }));
        const r = replaceAgentGroupMembers({ networkId: netId, groupId, nodeIds: body.node_ids, actorUserId: actor.user_id });
        if (!r.ok) return withCors(req, Response.json({ ok: false, error: r.error, ...(r.detail ? { detail: r.detail } : {}) }, { status: r.status }));
        logAudit(actor.user_id, actor.username, "agent_group_members_changed", "agent_group", groupId,
          JSON.stringify({ added: r.added, removed: r.removed }).slice(0, 4000), undefined, netId);
        // 组成员变了:这个组上有授权的成员按新权限重连(观察流按连接时的权限过滤)。
        if (r.added.length || r.removed.length) kick(usersGrantedGroup(groupId));
        return withCors(req, Response.json({ ok: true, group: r.group, added: r.added, removed: r.removed }));
      }
      if (groupId && !membersPath && req.method === "DELETE") {
        const r = deleteAgentGroup(netId, groupId);
        if (!r.ok) return withCors(req, Response.json({ ok: false, error: r.error }, { status: r.status }));
        logAudit(actor.user_id, actor.username, "agent_group_deleted", "agent_group", groupId,
          JSON.stringify({ affected_user_count: r.affected_user_ids.length }), undefined, netId);
        kick(r.affected_user_ids);
        return withCors(req, Response.json({ ok: true, affected_user_ids: r.affected_user_ids }));
      }
      return withCors(req, Response.json({ ok: false, error: "method not allowed" }, { status: 405 }));
    }

    // ── 多用户 Agent 权限:成员可访问的 Agent(owner/admin 管理) ──
    // GET  → { agent_access: 'all'|'granted', grants: [{node_id, alias, can_message}] }
    // PUT  { grants?: [{node_id | alias, can_message?}] | string[], agent_access?: 'all'|'granted' } → 整体替换
    // ── 任务(需求卡)的人员权限(RFC-038 §9):成员能看 / 能改哪些卡。owner/admin/Hub 管理员管理 ──
    // GET  → { task_access: 'all'|'scoped', restricted, project_grants: [{project_id, can_edit}] }
    // PUT  { task_access?, project_grants?: [{project_id, can_edit?}] | string[] } → 不传的字段保持原样;传了整体替换
    const taskGrantsMatch = url.pathname.match(/^\/api\/networks\/([^/]+)\/members\/([^/]+)\/task-grants$/);
    if (taskGrantsMatch && (req.method === "GET" || req.method === "PUT")) {
      const token = requestToken(req, { allowQueryToken: false });
      const resolved = token ? resolveToken(token) : null;
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (resolved.networkId) return withCors(req, Response.json({ ok: false, error: "user_token_required" }, { status: 403 }));
      const netId = decodeURIComponent(taskGrantsMatch[1]);
      const targetUid = decodeURIComponent(taskGrantsMatch[2]);
      const hubAdmin = resolved.user.role === "admin";
      const callerRole = resolvedCallerNetworkRole(resolved, netId);
      if (!hubAdmin && callerRole !== "owner" && callerRole !== "admin") {
        return withCors(req, Response.json({ ok: false, error: "owner/admin required" }, { status: 403 }));
      }
      const targetRole = getUserNetworkRole(targetUid, netId);
      if (!targetRole) return withCors(req, Response.json({ ok: false, error: "member_not_found" }, { status: 404 }));
      const view = () => ({
        ok: true, network_id: netId, user_id: targetUid, role: targetRole,
        task_access: getTaskAccessMode(netId, targetUid), restricted: isTaskScoped(targetUid, netId),
        project_grants: listProjectGrants(netId, targetUid),
      });
      if (req.method === "GET") return withCors(req, Response.json(view()));
      // 网络 admin 不能改 owner / 其他 admin(对他们本来也不生效)。
      if (!hubAdmin && callerRole !== "owner" && (targetRole === "owner" || targetRole === "admin")) {
        return withCors(req, Response.json({ ok: false, error: "owner required" }, { status: 403 }));
      }
      let body: any;
      try { body = await req.json(); } catch { return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 })); }
      if (!body || typeof body !== "object" || Array.isArray(body)) return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 }));
      if (body.task_access === undefined && body.project_grants === undefined) {
        return withCors(req, Response.json({ ok: false, error: "task_access or project_grants required" }, { status: 400 }));
      }
      const before = { task_access: getTaskAccessMode(netId, targetUid), project_grants: listProjectGrants(netId, targetUid) };
      const result = replaceTaskGrants({ networkId: netId, userId: targetUid, taskAccess: body.task_access, projectGrants: body.project_grants, actorUserId: resolved.user.user_id });
      if (!result.ok) {
        return withCors(req, Response.json({ ok: false, error: result.error, ...(result.detail ? { detail: result.detail } : {}) }, { status: result.status }));
      }
      logAudit(resolved.user.user_id, resolved.user.username, "member_task_grants_changed", "network", netId,
        JSON.stringify({ user_id: targetUid, before, after: { task_access: result.task_access, project_grants: result.project_grants } }).slice(0, 4000),
        undefined, netId);
      return withCors(req, Response.json(view()));
    }

    const grantsMatch = url.pathname.match(/^\/api\/networks\/([^/]+)\/members\/([^/]+)\/agent-grants$/);
    if (grantsMatch && (req.method === "GET" || req.method === "PUT")) {
      const token = requestToken(req, { allowQueryToken: false });
      const resolved = token ? resolveToken(token) : null;
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      // 授权是用户层面的管理动作,网络令牌(节点身份)不能改人的权限。
      if (resolved.networkId) return withCors(req, Response.json({ ok: false, error: "user_token_required" }, { status: 403 }));
      const netId = decodeURIComponent(grantsMatch[1]);
      const targetUid = decodeURIComponent(grantsMatch[2]);
      const hubAdmin = resolved.user.role === "admin";
      const callerRole = resolvedCallerNetworkRole(resolved, netId);
      if (!hubAdmin && callerRole !== "owner" && callerRole !== "admin") {
        return withCors(req, Response.json({ ok: false, error: "owner/admin required" }, { status: 403 }));
      }
      const targetRole = getUserNetworkRole(targetUid, netId);
      if (!targetRole) return withCors(req, Response.json({ ok: false, error: "member_not_found" }, { status: 404 }));
      if (req.method === "GET") {
        return withCors(req, Response.json({
          ok: true,
          network_id: netId,
          user_id: targetUid,
          role: targetRole,
          agent_access: getAgentAccessMode(netId, targetUid),
          restricted: isAgentRestricted(targetUid, netId),
          grants: listAgentGrants(netId, targetUid),
          group_grants: listGroupGrants(netId, targetUid),
          // 部门维度授权(admin 2026-11-05)：与组授权同构，展开源是部门子树。
          department_grants: listDepartmentGrants(netId, targetUid),
          // 覆盖率必须一起给：没填 department_id 的节点永远不可能被部门授权覆盖，
          // 否则用户会以为「授权了就该全看见」，然后在界面上找不到人。
          department_coverage: departmentCoverage(netId),
        }));
      }
      // 网络 admin 不能改 owner / 其他 admin 的授权(对他们本来也不生效,但别让 admin 去碰平级)。
      if (!hubAdmin && callerRole !== "owner" && (targetRole === "owner" || targetRole === "admin")) {
        return withCors(req, Response.json({ ok: false, error: "owner required" }, { status: 403 }));
      }
      let body: any;
      try { body = await req.json(); } catch { return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 })); }
      if (!body || typeof body !== "object" || Array.isArray(body)) return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 }));
      if (body.grants === undefined && body.node_ids === undefined && body.agent_access === undefined
        && body.group_grants === undefined && body.department_grants === undefined) {
        return withCors(req, Response.json({ ok: false, error: "grants or agent_access required" }, { status: 400 }));
      }
      const result = replaceAgentGrants({
        networkId: netId,
        userId: targetUid,
        grants: body.grants ?? body.node_ids,
        agentAccess: body.agent_access,
        groupGrants: body.group_grants,
        departmentGrants: body.department_grants,
        actorUserId: resolved.user.user_id,
      });
      if (!result.ok) {
        return withCors(req, Response.json({ ok: false, error: result.error, ...(result.detail ? { detail: result.detail } : {}) }, { status: result.status }));
      }
      logAudit(resolved.user.user_id, resolved.user.username, "member_agent_grants_changed", "network", netId,
        JSON.stringify({ user_id: targetUid, agent_access: result.agent_access, grants: result.grants.map((g) => ({ node_id: g.node_id, alias: g.alias, can_message: g.can_message })), group_grants: result.group_grants.map((g) => ({ group_id: g.group_id, can_message: g.can_message })), department_grants: result.department_grants.map((g) => ({ department_id: g.department_id, can_message: g.can_message })) }).slice(0, 4000),
        undefined, netId);
      // 已连着的观察流 / 用户流按旧权限鉴权过,断开让它按新权限重连。
      closeUserStreamsInNetwork(netId, targetUid);
      return withCors(req, Response.json({ ok: true, network_id: netId, user_id: targetUid, agent_access: result.agent_access, restricted: isAgentRestricted(targetUid, netId), grants: result.grants, group_grants: result.group_grants }));
    }

    // ── Agent 团队(#764):Agent 自己的组织树,和人的部门树无关。读:网络任何成员 / 本网络的节点令牌 / Hub 管理员;
    // 写:owner / admin / Hub 管理员全管;团队 owner_user_id 管自己的子树(规则在 agent-teams.ts);节点令牌只读。 ──
    const teamMatch = url.pathname.match(/^\/api\/networks\/([^/]+)\/agent-teams(?:\/([^/]+))?$/);
    const nodeTeamMatch = url.pathname.match(/^\/api\/networks\/([^/]+)\/nodes\/([^/]+)\/agent-team$/);
    if (teamMatch || nodeTeamMatch) {
      const token = requestToken(req, { allowQueryToken: false });
      const resolved = token ? resolveToken(token) : null;
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      const netId = decodeURIComponent((teamMatch ?? nodeTeamMatch)![1]);
      const notMember = () => withCors(req, Response.json({ ok: false, error: "not a member of this network" }, { status: 403 }));
      if (resolved.networkId && resolved.networkId !== netId) return notMember();
      const hubAdmin = isHubAdminCredential(resolved);
      const role = resolved.networkId ? null : resolvedCallerNetworkRole(resolved, netId);
      if (!hubAdmin && !role && !resolved.networkId) return notMember();
      if (!db.get("SELECT 1 AS x FROM networks WHERE network_id = ?1", netId)) return withCors(req, Response.json({ ok: false, error: "network_not_found" }, { status: 404 }));
      const canManage = hubAdmin || (!resolved.networkId && (role === "owner" || role === "admin"));
      // 只看授权 Agent 的成员:看不见的节点不出现在 members / lead 里(和 Agent 列表同一判据);写路径用同一个判据,看不见 = 404。
      const seen = !hubAdmin && !resolved.networkId && isAgentRestricted(resolved.user.user_id, netId) ? visibleAgents(resolved.user.user_id, netId) : null;
      const hidden = (n: { node_id: string; alias: string | null }) => !!seen && !seen.nodeIds.includes(n.node_id) && !(n.alias && seen.aliases.includes(n.alias));
      if (teamMatch && !teamMatch[2] && req.method === "GET") {
        return withCors(req, Response.json({ ok: true, network_id: netId, teams: listAgentTeams(netId, hidden) }));
      }
      const write = teamMatch ? (teamMatch[2] ? ["PATCH", "DELETE"] : ["POST"]) : ["PUT"];
      if (!write.includes(req.method)) return withCors(req, Response.json({ ok: false, error: "method_not_allowed" }, { status: 405 }));
      // null = 全管;节点令牌 / 普通成员 → 空集(任何写都 403);团队 owner → 自己的子树。
      const scope = canManage ? null : resolved.networkId ? new Set<string>() : ownedScope(netId, resolved.user.user_id);
      if (scope && scope.size === 0) return withCors(req, Response.json({ ok: false, error: AGENT_TEAM_SCOPE_DENIED }, { status: 403 }));
      let body: Record<string, unknown> = {};
      if (req.method !== "DELETE") {
        try { const b = await req.json(); body = b && typeof b === "object" && !Array.isArray(b) ? b as Record<string, unknown> : {}; } catch { return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 })); }
      }
      const teamId = teamMatch?.[2] ? decodeURIComponent(teamMatch[2]) : "";
      const nodeId = nodeTeamMatch ? decodeURIComponent(nodeTeamMatch[2]) : undefined;
      const r = nodeId !== undefined ? setNodeAgentTeam(netId, nodeId, scope, hidden, body.team_id)
        : req.method === "POST" ? createAgentTeam(netId, resolved.user.user_id, scope, hidden, body)
        : req.method === "PATCH" ? updateAgentTeam(netId, teamId, scope, hidden, body)
        : deleteAgentTeam(netId, teamId, scope);
      if (!r.ok) { const { ok: _ok, status, ...rest } = r; return withCors(req, Response.json({ ok: false, ...rest }, { status })); }
      logAudit(resolved.user.user_id, resolved.user.username, `agent_team_${req.method.toLowerCase()}`, "network", netId, JSON.stringify({ team_id: teamId || undefined, node_id: nodeId, ...body }).slice(0, 2000), undefined, netId);
      return withCors(req, Response.json(r, { status: req.method === "POST" ? 201 : 200 }));
    }

    // ── 多用户:网络里的人类成员通讯录 —— 任何成员(含受限成员)都能看,只有身份字段 ──
    const humansMatch = url.pathname.match(/^\/api\/networks\/([^/]+)\/humans$/);
    if (humansMatch && req.method === "GET") {
      const token = requestToken(req, { allowQueryToken: false });
      const resolved = token ? resolveToken(token) : null;
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      const netId = decodeURIComponent(humansMatch[1]);
      if (resolved.networkId && resolved.networkId !== netId) return withCors(req, Response.json({ ok: false, error: "not a member of this network" }, { status: 403 }));
      if (resolved.user.role !== "admin" && !resolvedCallerNetworkRole(resolved, netId)) {
        return withCors(req, Response.json({ ok: false, error: "not a member of this network" }, { status: 403 }));
      }
      const humans = getNetworkHumans(netId);
      // 在线状态(online / last_seen_at)只给用户令牌:节点令牌拿到的仍是原来的身份字段,不多得任何东西。
      if (isNodeCredential(resolved)) return withCors(req, Response.json({ ok: true, network_id: netId, humans }));
      const presence = getUserPresence(humans.map((h) => h.user_id));
      return withCors(req, Response.json({ ok: true, network_id: netId, humans: humans.map((h) => ({ ...h, ...presence.get(h.user_id)! })) }));
    }

    // ── 人类成员「近期目标与 OKR」（#6768 / 父卡 #6767）：
    // 读：本网人类成员、本网 ntok_ 节点、Hub 管理员；写：仅人类（本人可写自己，写他人限 owner/admin/Hub 管理员
    // 或目标成员所属部门 RFC-040 负责人 head.managed；ntok_ 一律 403 user_token_required）。
    // 全响应带 Cache-Control: no-store。 ──
    const memberGoalsMatch = url.pathname.match(/^\/api\/networks\/([^/]+)\/member-goals(?:\/([^/]+))?$/);
    if (memberGoalsMatch) {
      const noStoreJson = (body: unknown, status = 200) =>
        withCors(req, Response.json(body, { status, headers: { "Cache-Control": "no-store" } }));
      const token = requestToken(req, { allowQueryToken: false });
      const resolved = token ? resolveToken(token) : null;
      if (!resolved) return noStoreJson({ ok: false, error: "auth required" }, 401);
      const netId = decodeURIComponent(memberGoalsMatch[1]);
      if (resolved.networkId && resolved.networkId !== netId) {
        return noStoreJson({ ok: false, error: "not a member of this network" }, 403);
      }
      const hubAdmin = isHubAdminCredential(resolved);
      const role = resolved.networkId ? null : resolvedCallerNetworkRole(resolved, netId);
      if (!hubAdmin && !role && !resolved.networkId) {
        return noStoreJson({ ok: false, error: "not a member of this network" }, 403);
      }
      if (!db.get("SELECT 1 AS x FROM networks WHERE network_id = ?1", netId)) {
        return noStoreJson({ ok: false, error: "network_not_found" }, 404);
      }
      const canManageAll = !resolved.networkId && (hubAdmin || role === "owner" || role === "admin");
      const head = canManageAll || resolved.networkId
        ? { managed: new Set<string>(), strict: new Set<string>() }
        : headScope(netId, resolved.user.user_id);
      const perms = {
        selfUserId: resolved.networkId ? null : resolved.user.user_id,
        canManageAll,
        managedDeptIds: head.managed,
      };
      const rawTarget = memberGoalsMatch[2] ? decodeURIComponent(memberGoalsMatch[2]) : null;
      if (!rawTarget) {
        if (req.method !== "GET") return noStoreJson({ ok: false, error: "method_not_allowed" }, 405);
        return noStoreJson(listMemberGoals(netId, perms));
      }
      if (req.method === "GET") {
        if (rawTarget === "me" && resolved.networkId) {
          return noStoreJson({ ok: false, error: "user_token_required" }, 403);
        }
        const targetUserId = rawTarget === "me" ? resolved.user.user_id : rawTarget;
        const res = getMemberGoal(netId, targetUserId, perms);
        if (!res.ok) return noStoreJson({ ok: false, error: res.error }, res.status);
        return noStoreJson(res);
      }
      if (req.method === "PUT") {
        if (resolved.networkId) return noStoreJson({ ok: false, error: "user_token_required" }, 403);
        const targetUserId = rawTarget === "me" ? resolved.user.user_id : rawTarget;
        let body: Record<string, unknown> = {};
        try {
          const parsed = await req.json();
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return noStoreJson({ ok: false, error: "invalid JSON" }, 400);
          }
          body = parsed as Record<string, unknown>;
        } catch {
          return noStoreJson({ ok: false, error: "invalid JSON" }, 400);
        }
        const res = putMemberGoal(netId, targetUserId, resolved.user.user_id, body, perms);
        if (!res.ok) return noStoreJson({ ok: false, error: res.error }, res.status);
        auditDepartment(
          resolved.user,
          "member_goal_updated",
          netId,
          JSON.stringify({ user_id: targetUserId, has_goal: res.goal !== null, okr_count: res.okrs.length }),
        );
        return noStoreJson(res);
      }
      return noStoreJson({ ok: false, error: "method_not_allowed" }, 405);
    }

    // ── 组织与部门「近期大目标」（#6762 / 父卡 #6761）：
    // 读：本网人类成员、本网 ntok_ 节点、Hub 管理员；写：仅人类（root 限 owner/admin 或 Hub 管理员，
    // 部门限 owner/admin/Hub 管理员或 RFC-040 该部门负责人 head.managed；ntok_ 一律 403 user_token_required）。
    // 全响应带 Cache-Control: no-store。 ──
    const orgGoalsMatch = url.pathname.match(/^\/api\/networks\/([^/]+)\/org-goals(?:\/([^/]+)(\/history)?)?$/);
    if (orgGoalsMatch) {
      const noStoreJson = (body: unknown, status = 200) =>
        withCors(req, Response.json(body, { status, headers: { "Cache-Control": "no-store" } }));
      const token = requestToken(req, { allowQueryToken: false });
      const resolved = token ? resolveToken(token) : null;
      if (!resolved) return noStoreJson({ ok: false, error: "auth required" }, 401);
      const netId = decodeURIComponent(orgGoalsMatch[1]);
      if (resolved.networkId && resolved.networkId !== netId) {
        return noStoreJson({ ok: false, error: "not a member of this network" }, 403);
      }
      const hubAdmin = isHubAdminCredential(resolved);
      const role = resolved.networkId ? null : resolvedCallerNetworkRole(resolved, netId);
      if (!hubAdmin && !role && !resolved.networkId) {
        return noStoreJson({ ok: false, error: "not a member of this network" }, 403);
      }
      if (!db.get("SELECT 1 AS x FROM networks WHERE network_id = ?1", netId)) {
        return noStoreJson({ ok: false, error: "network_not_found" }, 404);
      }
      const canManage = !resolved.networkId && (hubAdmin || role === "owner" || role === "admin");
      const head = canManage || resolved.networkId ? { managed: new Set<string>(), strict: new Set<string>() } : headScope(netId, resolved.user.user_id);
      const perms = {
        canEditRoot: canManage,
        canEditDept: (deptId: string) => canManage || head.managed.has(deptId),
      };
      let scopeId: string | null;
      try { scopeId = orgGoalsMatch[2] ? decodeURIComponent(orgGoalsMatch[2]) : null; }
      catch { return noStoreJson({ ok: false, error: "department_not_found" }, 404); }
      if (!scopeId) {
        if (req.method !== "GET") return noStoreJson({ ok: false, error: "method_not_allowed" }, 405);
        return noStoreJson(listOrgGoals(netId, perms));
      }
      if (orgGoalsMatch[3] && req.method !== "GET") return noStoreJson({ ok: false, error: "method_not_allowed" }, 405);
      if (req.method === "GET") {
        const res = orgGoalsMatch[3] ? orgGoalHistory(netId, scopeId, url.searchParams) : getOrgGoal(netId, scopeId, perms);
        if (!res.ok) return noStoreJson({ ok: false, error: res.error }, res.status);
        return noStoreJson(res);
      }
      if (req.method === "PUT") {
        if (resolved.networkId) return noStoreJson({ ok: false, error: "user_token_required" }, 403);
        let body: Record<string, unknown> = {};
        try {
          const parsed = await req.json();
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return noStoreJson({ ok: false, error: "invalid JSON" }, 400);
          }
          body = parsed as Record<string, unknown>;
        } catch {
          return noStoreJson({ ok: false, error: "invalid JSON" }, 400);
        }
        let changed = false;
        const res = putOrgGoal(netId, scopeId, resolved.user.user_id, body, perms, () => { changed = true; });
        if (!res.ok) return noStoreJson({ ok: false, error: res.error }, res.status);
        if (changed) auditDepartment(
          resolved.user,
          "org_goal_updated",
          netId,
          JSON.stringify({ scope_id: scopeId, has_goal: res.goal !== null, has_doc: res.has_doc }),
        );
        return noStoreJson(res);
      }
      return noStoreJson({ ok: false, error: "method_not_allowed" }, 405);
    }

    // ── 网络默认总控协调节点配置（#6913 / 父卡 #6893）──
    const commanderMatch = url.pathname.match(/^\/api\/networks\/([^/]+)\/commander$/);
    if (commanderMatch) {
      const noStoreJson = (body: unknown, status = 200) =>
        withCors(req, Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } }));
      const token = requestToken(req, { allowQueryToken: false });
      const resolved = token ? resolveToken(token) : null;
      if (!resolved) return noStoreJson({ ok: false, error: "auth required" }, 401);
      let netId: string;
      try { netId = decodeURIComponent(commanderMatch[1]); }
      catch { return noStoreJson({ ok: false, error: "invalid_network_id" }, 400); }
      if (resolved.networkId && resolved.networkId !== netId) {
        return noStoreJson({ ok: false, error: "not a member of this network" }, 403);
      }
      const hubAdmin = isHubAdminCredential(resolved);
      const role = resolved.networkId ? null : resolvedCallerNetworkRole(resolved, netId);
      if (!hubAdmin && !role && !resolved.networkId) {
        return noStoreJson({ ok: false, error: "not a member of this network" }, 403);
      }
      if (!db.get("SELECT 1 AS x FROM networks WHERE network_id = ?1", netId)) {
        return noStoreJson({ ok: false, error: "network_not_found" }, 404);
      }
      if (req.method === "GET") {
        return noStoreJson(getNetworkCommanderConfig(netId));
      }
      if (req.method === "PUT") {
        if (resolved.networkId) return noStoreJson({ ok: false, error: "user_token_required" }, 403);
        if (!hubAdmin && role !== "owner" && role !== "admin") {
          return noStoreJson({ ok: false, error: "permission_denied" }, 403);
        }
        let body: Record<string, unknown> = {};
        try {
          const parsed = await req.json();
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return noStoreJson({ ok: false, error: "invalid JSON" }, 400);
          }
          body = parsed as Record<string, unknown>;
        } catch {
          return noStoreJson({ ok: false, error: "invalid JSON" }, 400);
        }
        const res = putNetworkCommanderConfig(netId, resolved.user.user_id, body);
        if (!res.ok) return noStoreJson({ ok: false, error: res.error }, res.status);
        return noStoreJson(res);
      }
      return noStoreJson({ ok: false, error: "method_not_allowed" }, 405);
    }

    // ── 组织架构(board #419):部门 + 成员所在部门。读:网络任何成员 / 本网络的节点令牌 / Hub 管理员;
    // 写:网络 owner / admin、Hub 管理员(节点令牌不能写)。规则在 departments.ts。
    // RFC-040(#455)部门负责人:每次请求按 leader_user_id 现算「我负责的部门 + 全部下级」(department-heads.ts),
    // 在这棵子树里也能写;越出子树 → 403 department_scope_denied(固定一个错误)。不是负责人的成员与以前逐字节相同。 ──
    const deptMatch = url.pathname.match(/^\/api\/networks\/([^/]+)\/departments(?:\/([^/]+))?$/);
    const memberDeptMatch = url.pathname.match(/^\/api\/networks\/([^/]+)\/members\/([^/]+)\/department$/);
    const nodeDeptMatch = url.pathname.match(/^\/api\/networks\/([^/]+)\/nodes\/([^/]+)\/department$/);
    const deptSubMatch = url.pathname.match(/^\/api\/networks\/([^/]+)\/departments\/([^/]+)\/(project-grants|nodes|group)$/);
    if (deptMatch || memberDeptMatch || deptSubMatch || nodeDeptMatch) {
      const token = requestToken(req, { allowQueryToken: false });
      const resolved = token ? resolveToken(token) : null;
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      const netId = decodeURIComponent((deptMatch ?? memberDeptMatch ?? deptSubMatch ?? nodeDeptMatch)![1]);
      if (resolved.networkId && resolved.networkId !== netId) return withCors(req, Response.json({ ok: false, error: "not a member of this network" }, { status: 403 }));
      const hubAdmin = isHubAdminCredential(resolved);
      const role = resolved.networkId ? null : resolvedCallerNetworkRole(resolved, netId);
      if (!hubAdmin && !role && !resolved.networkId) return withCors(req, Response.json({ ok: false, error: "not a member of this network" }, { status: 403 }));
      if (!db.get("SELECT 1 AS x FROM networks WHERE network_id = ?1", netId)) return withCors(req, Response.json({ ok: false, error: "network_not_found" }, { status: 404 }));
      const canManage = hubAdmin || (!resolved.networkId && (role === "owner" || role === "admin"));
      // 负责人范围:只算人(节点令牌不是人);owner / admin 本来全管,不必算。viewer 在 headScope 里恒为空。
      const head = canManage || resolved.networkId ? { managed: new Set<string>(), strict: new Set<string>() } : headScope(netId, resolved.user.user_id);
      const isHead = head.managed.size > 0;
      const scopeDenied = () => withCors(req, Response.json({ ok: false, error: DEPARTMENT_SCOPE_DENIED }, { status: 403 }));
      if (deptMatch && !deptMatch[2] && req.method === "GET") {
        const listed = listDepartments(netId);
        // viewer_can:manage = 能改名 / 移动 / 删除 / 换负责人;create_child = 能在它下面建子部门。
        // project_grants(部门项目授权)只给 owner / admin:项目 id 不对只看相关任务的成员公开。
        const departments = listed.departments.map((d) => ({ ...d, viewer_can: { manage: canManage || head.strict.has(d.id), create_child: canManage || head.managed.has(d.id) } }));
        // agents_unassigned = 轴2 里没有显式归属的 Agent 数。Dashboard 的「未分组」必须用它，
        // 不能用「人的未分配」去填（#2822：那是另一个轴，混了就会出现「105 个 Agent 在未分组」）。
        return withCors(req, Response.json({ ok: true, network_id: netId, departments, members: listed.members, agents_unassigned: listed.agents_unassigned, ...(canManage ? { project_grants: listDepartmentProjectGrants(netId) } : {}) }));
      }
      if (deptSubMatch) {
        const deptId = decodeURIComponent(deptSubMatch[2]);
        const subtree = departmentSubtree(netId, deptId);
        if (!subtree.size) return withCors(req, Response.json({ ok: false, error: "department_not_found" }, { status: 404 }));
        if (deptSubMatch[3] === "nodes") {
          // 本部门(含下级)成员拥有的节点:只读的状态与健康(RFC-040 Q3 —— 能管人 ≠ 能用 / 能管他的 Agent)。
          if (req.method !== "GET") return withCors(req, Response.json({ ok: false, error: "method_not_allowed" }, { status: 405 }));
          if (!canManage && !head.managed.has(deptId)) return scopeDenied();
          const owners = membersIn(netId, subtree);
          const rows = db.all<{ node_id: string; alias: string | null; display_name: string | null; owner_user_id: string | null }>(
            "SELECT node_id, alias, display_name, owner_user_id FROM nodes WHERE network_id = ?1 AND owner_user_id IS NOT NULL ORDER BY alias, node_id", netId,
          ).filter((n) => owners.has(n.owner_user_id!));
          const withStream = canSeeTaskStreams(resolved, token);
          const nodes = rows.map((n) => {
            const session = db.get<{ status: string | null; last_seen_at: string | null }>(
              "SELECT status, last_seen_at FROM sessions WHERE node_id = ?1 AND network_id = ?2 ORDER BY last_seen_at DESC LIMIT 1", n.node_id, netId,
            );
            const h = n.alias ? readNodeHealth(netId, n.alias) : null;
            const status = session?.status ?? "offline";
            const stream = withStream ? taskStreamStatus(netId, n.node_id, n.alias, status, Date.now()) : null;
            return {
              node_id: n.node_id, alias: n.alias, display_name: n.display_name, owner_user_id: n.owner_user_id,
              status, last_seen_at: session?.last_seen_at ?? null, ...stream?.fields,
              health: h?.health ?? null, degraded: degradedField(h, stream?.down).degraded ?? [],
            };
          });
          return withCors(req, Response.json({ ok: true, network_id: netId, department_id: deptId, nodes }));
        }
        if (deptSubMatch[3] === "group") {
          // RFC-042(#457)部门群:GET 看部门挂着的群,POST 建群。Agent(节点令牌)不进群,一律 403。
          // 建:owner / admin / Hub 管理员,或这个部门(含上级)的负责人。读:上面这些人,和群成员;别人 → 404(不暴露有没有群)。
          if (resolved.networkId) return withCors(req, Response.json({ ok: false, error: "humans_only" }, { status: 403 }));
          const mayCreate = canManage || head.managed.has(deptId);
          if (req.method === "GET") {
            const linked = getDepartmentGroup(netId, deptId);
            // 兜底对账(RFC-042 §4):读之前先把成员对齐,再判「是不是成员」。
            if (linked) groupTx(() => { syncDepartmentGroups(netId, linked.id); });
            const group = linked ? getDepartmentGroup(netId, deptId) : null;
            if (!group || (!mayCreate && !isGroupMember(group.id, resolved.user.user_id))) {
              return withCors(req, Response.json({ ok: false, error: "department_group_not_found" }, { status: 404 }));
            }
            const viewerCan = groupViewerCan(group, isGroupMember(group.id, resolved.user.user_id), canManage, head.managed);
            return withCors(req, Response.json({ ok: true, network_id: netId, department_id: deptId, group: { ...group, viewer_can: viewerCan }, members: listGroupMembers(group.id) }));
          }
          if (req.method !== "POST") return withCors(req, Response.json({ ok: false, error: "method_not_allowed" }, { status: 405 }));
          if (!mayCreate) return isHead ? scopeDenied() : withCors(req, Response.json({ ok: false, error: "owner/admin required" }, { status: 403 }));
          let groupBody: Record<string, unknown> = {};
          try { const t = await req.text(); const b = t ? JSON.parse(t) : {}; groupBody = b && typeof b === "object" && !Array.isArray(b) ? b as Record<string, unknown> : {}; } catch { return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 })); }
          const r = createDepartmentGroup(netId, deptId, resolved.user.user_id, groupBody);
          if (!r.ok) {
            const { ok: _ok, status, ...rest } = r;
            return withCors(req, Response.json({ ok: false, ...rest }, { status }));
          }
          auditDepartment(resolved.user, "department_group_created", netId, JSON.stringify({ id: deptId, group_id: r.group.id, members: r.members.length, ...(canManage ? {} : { via: "leader" }) }));
          const createdCan = groupViewerCan(r.group, r.members.some((m) => m.user_id === resolved.user.user_id), canManage, head.managed);
          return withCors(req, Response.json({ ok: true, network_id: netId, department_id: deptId, group: { ...r.group, viewer_can: createdCan }, members: r.members }, { status: 201 }));
        }
        // 部门项目授权:只有 owner / admin(和按人授权一样)。
        if (!canManage) return withCors(req, Response.json({ ok: false, error: "owner/admin required" }, { status: 403 }));
        if (req.method === "GET") {
          return withCors(req, Response.json({ ok: true, network_id: netId, department_id: deptId, project_grants: listDepartmentProjectGrants(netId, deptId).map(({ project_id, can_edit }) => ({ project_id, can_edit })) }));
        }
        if (req.method !== "PUT") return withCors(req, Response.json({ ok: false, error: "method_not_allowed" }, { status: 405 }));
        let grantBody: Record<string, unknown> = {};
        try { const b = await req.json(); grantBody = b && typeof b === "object" && !Array.isArray(b) ? b as Record<string, unknown> : {}; } catch { return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 })); }
        const r = replaceDepartmentProjectGrants(netId, deptId, grantBody.project_grants, resolved.user.user_id);
        if (!r.ok) return withCors(req, Response.json({ ok: false, error: r.error, ...(r.detail ? { detail: r.detail } : {}) }, { status: r.status }));
        auditDepartment(resolved.user, "department_project_grants_set", netId, JSON.stringify({ id: deptId, project_grants: r.project_grants }));
        // 子树里的人看见的卡变了:断开实时流让它按新权限重连。
        for (const uid of membersIn(netId, subtree)) closeUserStreamsInNetwork(netId, uid);
        return withCors(req, Response.json({ ok: true, network_id: netId, department_id: deptId, project_grants: r.project_grants }));
      }
      if (!["POST", "PATCH", "PUT", "DELETE"].includes(req.method)) return withCors(req, Response.json({ ok: false, error: "method_not_allowed" }, { status: 405 }));
      if (!canManage && !isHead) return withCors(req, Response.json({ ok: false, error: "owner/admin required" }, { status: 403 }));
      let body: Record<string, unknown> = {};
      if (req.method !== "DELETE") {
        try { const b = await req.json(); body = b && typeof b === "object" && !Array.isArray(b) ? b as Record<string, unknown> : {}; } catch { return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 })); }
      }
      const reply = (r: { ok: boolean; status?: number } & Record<string, unknown>, okStatus = 200) => {
        const { status, ...rest } = r;
        return withCors(req, Response.json(rest, { status: r.ok ? okStatus : status ?? 400 }));
      };
      // 负责人的写:只在本部门子树里。部门 / 上级不存在的情况交给 departments.ts 回原来的 404 / 400。
      const exists = (id: unknown) => typeof id === "string" && departmentSubtree(netId, id).size > 0;
      const blank = (v: unknown) => v === undefined || v === null || v === "";
      const inManaged = (id: unknown) => typeof id === "string" && head.managed.has(id);
      const leaderOk = (v: unknown) => blank(v) || (typeof v === "string" && membersIn(netId, head.managed).has(v));
      const via = canManage ? "admin" : "leader";
      // 组织架构变了,负责人们的「本部门」跟着变:断开他们(和被调动的人)的实时流,按新权限重连。
      const leadersBefore = departmentLeaders(netId);
      const kick = (extra: string[] = []) => { for (const uid of new Set([...leadersBefore, ...departmentLeaders(netId), ...extra])) closeUserStreamsInNetwork(netId, uid); };
      // Agent(节点)显式归属部门:只有 owner / admin(以及 Hub 管理员)。
      // 负责人对自己部门的 Agent 也可调动 —— 和「人」的调动同一条 scope 规则。
      if (nodeDeptMatch) {
        if (req.method !== "PUT") return withCors(req, Response.json({ ok: false, error: "method_not_allowed" }, { status: 405 }));
        const targetNode = decodeURIComponent(nodeDeptMatch[2]);
        if (!canManage) {
          const current = db.get<{ department_id: string | null }>("SELECT department_id FROM nodes WHERE network_id = ?1 AND node_id = ?2", netId, targetNode);
          if (current && (!inManaged(current.department_id) || (!inManaged(body.department_id) && (blank(body.department_id) || exists(body.department_id))))) return scopeDenied();
        }
        const r = setAgentDepartment(netId, targetNode, body.department_id);
        if (r.ok) auditDepartment(resolved.user, "agent_department_set", netId, `${targetNode} → ${r.department_id ?? "(unassigned)"}${via === "leader" ? " via=leader" : ""}`);
        return reply(r);
      }
      if (memberDeptMatch) {
        if (req.method !== "PUT") return withCors(req, Response.json({ ok: false, error: "method_not_allowed" }, { status: 405 }));
        const targetUid = decodeURIComponent(memberDeptMatch[2]);
        if (!canManage) {
          // 调动只在子树内:人原来在本部门(含下级),目标也在本部门。调进 / 调出(含「未分配」)归管理员。
          const current = db.get<{ department_id: string | null }>("SELECT department_id FROM network_members WHERE network_id = ?1 AND user_id = ?2", netId, targetUid);
          if (current && (!inManaged(current.department_id) || (!inManaged(body.department_id) && (blank(body.department_id) || exists(body.department_id))))) return scopeDenied();
        }
        const r = setMemberDepartment(netId, targetUid, body.department_id);
        if (r.ok) {
          auditDepartment(resolved.user, "member_department_set", netId, `${targetUid} → ${r.department_id ?? "(unassigned)"}${via === "leader" ? " via=leader" : ""}`);
          kick([targetUid]);
        }
        return reply(r);
      }
      const deptId = deptMatch![2] ? decodeURIComponent(deptMatch![2]) : null;
      const tag = (detail: Record<string, unknown>) => JSON.stringify(via === "leader" ? { ...detail, via } : detail);
      if (!deptId && req.method === "POST") {
        if (!canManage) {
          // 只能建在本部门(含下级)下面;建顶层部门归管理员。新部门的负责人必须是本部门成员。
          if (blank(body.parent_id) || (exists(body.parent_id) && !inManaged(body.parent_id))) return scopeDenied();
          if (!leaderOk(body.leader_user_id)) return scopeDenied();
        }
        const r = createDepartment(netId, resolved.user.user_id, body);
        if (r.ok) {
          auditDepartment(resolved.user, "department_created", netId, tag({ id: r.department.id, name: r.department.name, parent_id: r.department.parent_id }));
          kick();
        }
        return reply(r, 201);
      }
      if (deptId && req.method === "PATCH") {
        if (!canManage && exists(deptId)) {
          // 自己负责的那个部门(名字 / 上级 / 负责人)归上一级负责人或管理员;下级部门只能在子树里挪。
          if (!head.strict.has(deptId)) return scopeDenied();
          if (body.parent_id !== undefined && (blank(body.parent_id) || (exists(body.parent_id) && !inManaged(body.parent_id)))) return scopeDenied();
          if (body.leader_user_id !== undefined && !leaderOk(body.leader_user_id)) return scopeDenied();
        }
        const r = updateDepartment(netId, deptId, body);
        if (r.ok) {
          auditDepartment(resolved.user, "department_updated", netId, tag({ id: deptId, ...body }));
          kick();
        }
        return reply(r);
      }
      if (deptId && req.method === "DELETE") {
        if (!canManage && exists(deptId) && !head.strict.has(deptId)) return scopeDenied();
        const r = deleteDepartment(netId, deptId);
        if (r.ok) {
          auditDepartment(resolved.user, "department_deleted", netId, via === "leader" ? `${deptId} via=leader` : deptId);
          kick();
        }
        return reply(r as { ok: boolean; status?: number } & Record<string, unknown>);
      }
      return withCors(req, Response.json({ ok: false, error: "method_not_allowed" }, { status: 405 }));
    }

    // ── RFC-042(#457):群(目前只有部门群)。
    // GET …/chat-groups = 我在里面的群(owner / admin / Hub 管理员看到全部);GET …/chat-groups/:gid = 群资料 + 成员
    // (群成员、owner / admin、该部门(含上级)负责人;别人 404)。建群走 POST …/departments/:dept/group。
    // 第二个 PR:PATCH …/chat-groups/:gid {name} 改群名;POST …/chat-groups/:gid/members {user_id} 手动拉人;
    // DELETE …/chat-groups/:gid/members/:uid 手动移人(source='department' 的人 → 409 department_member)。
    // 管群 = owner / admin / Hub 管理员,或挂部门的群的该部门(含上级)负责人。看得见但管不了 → 403 group_manage_denied;
    // 看不见 → 404 group_not_found(不暴露有没有群)。Agent(节点令牌)不进群,一律 403 humans_only。 ──
    const chatGroupsMatch = url.pathname.match(/^\/api\/networks\/([^/]+)\/chat-groups(?:\/([^/]+)(?:\/(members|messages|read)(?:\/([^/]+))?)?)?$/);
    if (chatGroupsMatch) {
      const token = requestToken(req, { allowQueryToken: false });
      const resolved = token ? resolveToken(token) : null;
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (resolved.networkId) return withCors(req, Response.json({ ok: false, error: "humans_only" }, { status: 403 }));
      const netId = decodeURIComponent(chatGroupsMatch[1]);
      const hubAdmin = isHubAdminCredential(resolved);
      const role = resolvedCallerNetworkRole(resolved, netId);
      if (!hubAdmin && !role) return withCors(req, Response.json({ ok: false, error: "not a member of this network" }, { status: 403 }));
      const canManage = hubAdmin || role === "owner" || role === "admin";
      const gid = chatGroupsMatch[2] ? decodeURIComponent(chatGroupsMatch[2]) : null;
      const sub = chatGroupsMatch[3];
      const memberUid = chatGroupsMatch[4] ? decodeURIComponent(chatGroupsMatch[4]) : null;
      // viewer 当负责人不获得任何东西(headScope 已保证);owner / admin 本来全管,不必算。
      const managed = canManage ? new Set<string>() : headScope(netId, resolved.user.user_id).managed;
      if (!gid) {
        if (req.method !== "GET") return withCors(req, Response.json({ ok: false, error: "method_not_allowed" }, { status: 405 }));
        // 第三个 PR:每个群附上我的 unread / last_message_at(只对我在里面的群;管理者看到的非成员群是 0 / null —— 不让管理身份窥探消息时间)。
        // App 补口(只增):last_message 预览(同一口径,非成员群 null)和 viewer_can {manage, post}(与写接口同一判据)。
        // listGroupThreads 已经批量带上 last_message,整张列表固定几次查询,不逐群查。
        const threads = new Map(listGroupThreads(netId, resolved.user.user_id).map((t) => [t.group_id, t]));
        const groups = listVisibleGroups(netId, resolved.user.user_id, canManage).map((g) => {
          const t = g.is_member ? threads.get(g.id) : undefined;
          return { ...g, unread: t?.unread ?? 0, last_message_at: t?.last_at ?? null, last_message: t?.last_message ?? null, viewer_can: groupViewerCan(g, g.is_member, canManage, managed) };
        });
        return withCors(req, Response.json({ ok: true, network_id: netId, groups }));
      }
      const notFound = () => withCors(req, Response.json({ ok: false, error: "group_not_found" }, { status: 404 }));
      // 第三个 PR(群消息):GET / POST …/:gid/messages、POST …/:gid/read。只认**当前群成员** —— owner / admin / 负责人
      // 不是成员也读不到消息(他们看得到群资料,但消息只给群里的人);别人(含被移出的人)一律 404 group_not_found。
      if (sub === "messages" || sub === "read") {
        if (memberUid) return notFound();
        const ok = (sub === "messages" && (req.method === "GET" || req.method === "POST")) || (sub === "read" && req.method === "POST");
        if (!ok) return withCors(req, Response.json({ ok: false, error: "method_not_allowed" }, { status: 405 }));
        if (!memberGroup(netId, gid, resolved.user.user_id)) return notFound();
        const failedMsg = (r: { status: number; error: string }) => withCors(req, Response.json({ ok: false, error: r.error }, { status: r.status }));
        if (sub === "messages" && req.method === "GET") {
          const page = listGroupMessages(gid, resolved.user.user_id, Number(url.searchParams.get("limit")) || 50, url.searchParams.get("before"));
          if ("ok" in page) return failedMsg(page);
          return withCors(req, Response.json({ ok: true, network_id: netId, group_id: gid, ...page, unread: groupUnreadFor(gid, resolved.user.user_id) }));
        }
        let mbody: Record<string, unknown> = {};
        try { const t = await req.text(); const b = t ? JSON.parse(t) : {}; if (!b || typeof b !== "object" || Array.isArray(b)) throw new Error("not an object"); mbody = b as Record<string, unknown>; } catch { return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 })); }
        if (sub === "read") {
          const r = markGroupRead(netId, gid, resolved.user.user_id, mbody.seq);
          if (!r.ok) return failedMsg(r);
          return withCors(req, Response.json({ ok: true, network_id: netId, group_id: gid, last_read_seq: r.last_read_seq, unread: r.unread }));
        }
        const sent = sendGroupMessage({
          networkId: netId, groupId: gid,
          sender: { userId: resolved.user.user_id, username: resolved.user.username },
          message: mbody.message, attachments: mbody.attachments, clientRequestId: mbody.client_request_id,
        });
        if (!sent.ok) return failedMsg(sent);
        return withCors(req, Response.json({ ok: true, network_id: netId, group_id: gid, message: sent.message, duplicate: sent.duplicate, delivered_to: sent.delivered_to }));
      }
      if (!sub && req.method === "GET") {
        const got = readGroup(netId, gid, resolved.user.user_id, canManage, managed);
        if (!got) return notFound();
        return withCors(req, Response.json({ ok: true, network_id: netId, ...got }));
      }
      const allowed = (!sub && req.method === "PATCH") || (sub === "members" && !memberUid && req.method === "POST") || (sub === "members" && memberUid && req.method === "DELETE");
      if (!allowed) return withCors(req, Response.json({ ok: false, error: "method_not_allowed" }, { status: 405 }));
      const group = groupById(netId, gid);
      if (!group) return notFound();
      if (!canManageGroup(group, canManage, managed)) {
        return isGroupMember(gid, resolved.user.user_id)
          ? withCors(req, Response.json({ ok: false, error: "group_manage_denied" }, { status: 403 }))
          : notFound();
      }
      let body: Record<string, unknown> = {};
      if (req.method !== "DELETE") {
        try { const t = await req.text(); const b = t ? JSON.parse(t) : {}; body = b && typeof b === "object" && !Array.isArray(b) ? b as Record<string, unknown> : {}; } catch { return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 })); }
      }
      const via = canManage ? {} : { via: "leader" };
      const failed = (r: { status: number; error: string }) => withCors(req, Response.json({ ok: false, error: r.error }, { status: r.status }));
      if (!sub) {
        const r = renameGroup(netId, gid, body);
        if (!r.ok) return failed(r);
        auditDepartment(resolved.user, "chat_group_renamed", netId, JSON.stringify({ group_id: gid, name: r.group.name, ...via }));
        return withCors(req, Response.json({ ok: true, network_id: netId, group: { ...r.group, viewer_can: groupViewerCan(r.group, isGroupMember(gid, resolved.user.user_id), canManage, managed) } }));
      }
      if (!memberUid) {
        const r = addManualMember(netId, gid, body.user_id);
        if (!r.ok) return failed(r);
        auditDepartment(resolved.user, "chat_group_member_added", netId, JSON.stringify({ group_id: gid, user_id: r.member.user_id, ...via }));
        return withCors(req, Response.json({ ok: true, network_id: netId, group_id: gid, member: r.member }, { status: 201 }));
      }
      const r = removeManualMember(netId, gid, memberUid);
      if (!r.ok) return failed(r);
      auditDepartment(resolved.user, "chat_group_member_removed", netId, JSON.stringify({ group_id: gid, user_id: memberUid, ...via }));
      return withCors(req, Response.json({ ok: true, network_id: netId, group_id: gid, removed: memberUid }));
    }

    // ── V3.13: Network members + invites ──
    const membersMatch = url.pathname.match(/^\/api\/networks\/([^/]+)\/members(?:\/([^/]+))?$/);
    if (membersMatch) {
      const netId = membersMatch[1];
      const targetUid = membersMatch[2];
      const membersMethodAllowed = targetUid
        ? (req.method === "PUT" || req.method === "DELETE")
        : (req.method === "GET" || req.method === "POST");
      if (membersMethodAllowed) {
      const token = req.headers.get("Authorization")?.replace("Bearer ", "") || url.searchParams.get("token");
      if (!token) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      const resolved = resolveToken(token);
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "invalid token", ...(tokenRejection(token) ?? {}) }, { status: 401 }));
      if (isNodeCredential(resolved)) return userTokenRequired(req);
      const callerRole = resolvedCallerNetworkRole(resolved, netId);
      if (!callerRole) return withCors(req, Response.json({ ok: false, error: "not a member of this network" }, { status: 403 }));

      if (req.method === "GET" && !targetUid) {
        if (!["owner", "admin"].includes(callerRole)) return withCors(req, Response.json({ ok: false, error: "owner/admin required" }, { status: 403 }));
        const members = getNetworkMembers(netId);
        return withCors(req, Response.json({ ok: true, members }));
      }
      if (req.method === "POST" && !targetUid) {
        if (!["owner", "admin"].includes(callerRole)) return withCors(req, Response.json({ ok: false, error: "owner/admin required" }, { status: 403 }));
        const body = await req.json() as any;
        // agent_access 缺省 'granted'(新成员看不到任何 Agent);owner/admin 可显式传 'all' 加一个完全信任的成员。
        if (body.agent_access !== undefined && body.agent_access !== "all" && body.agent_access !== "granted") {
          return withCors(req, Response.json({ ok: false, error: "invalid_agent_access" }, { status: 400 }));
        }
        // task_access 缺省 newMemberTaskAccess(role)(RFC-038 §9.4,#746 起 member/viewer 为 'scoped');显式传 'all' / 'scoped' 覆盖。
        if (body.task_access !== undefined && body.task_access !== "all" && body.task_access !== "scoped") {
          return withCors(req, Response.json({ ok: false, error: "invalid_task_access" }, { status: 400 }));
        }
        const result = addNetworkMember(netId, body.user_id, body.role || "member", resolved.user.user_id, { agentAccess: body.agent_access, taskAccess: body.task_access });
        if (result.ok) logAudit(resolved.user.user_id, resolved.user.username, "member_added", "network", netId, `${body.user_id} as ${body.role || "member"} agent_access=${body.agent_access === "all" ? "all" : "granted"} task_access=${body.task_access ?? newMemberTaskAccess(body.role || "member")}`, undefined, netId);
        return withCors(req, Response.json(result, { status: result.ok ? 200 : 400 }));
      }
      if (req.method === "PUT" && targetUid) {
        let body: any;
        try { body = await req.json(); } catch { return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 })); }
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 }));
        }
        if ("display_name" in body) {
          if (resolved.user.user_id !== targetUid && !["owner", "admin"].includes(callerRole)) {
            return withCors(req, Response.json({ ok: false, error: "owner/admin required" }, { status: 403 }));
          }
          // Never mix a nickname edit with an owner-only role change.
          if (Object.keys(body).length !== 1) return withCors(req, Response.json({ ok: false, error: "invalid_member_patch" }, { status: 400 }));
          const name = validateHumanDisplayName(body.display_name);
          if (!name.ok) return withCors(req, Response.json({ ok: false, error: "invalid_display_name", reason: name.reason }, { status: 400 }));
          if (!setMemberDisplayName(netId, resolved.user.user_id, targetUid, name.value)) {
            return withCors(req, Response.json({ ok: false, error: "member_not_found" }, { status: 404 }));
          }
          logAudit(resolved.user.user_id, resolved.user.username, "member_display_name_changed", "network", netId, targetUid, undefined, netId);
          return withCors(req, Response.json({ ok: true, user_id: targetUid, display_name: name.value }));
        }
        if (callerRole !== "owner") return withCors(req, Response.json({ ok: false, error: "owner required" }, { status: 403 }));
        const result = updateMemberRole(netId, targetUid, body.role);
        if (result.ok) {
          logAudit(resolved.user.user_id, resolved.user.username, "member_role_changed", "network", netId, `${targetUid} → ${body.role}`, undefined, netId);
          closeUserStreamsInNetwork(netId, targetUid);
        }
        return withCors(req, Response.json(result, { status: result.ok ? 200 : 400 }));
      }
      if (req.method === "DELETE" && targetUid) {
        if (!["owner", "admin"].includes(callerRole)) return withCors(req, Response.json({ ok: false, error: "owner/admin required" }, { status: 403 }));
        const result = removeNetworkMember(netId, targetUid);
        if (result.ok) {
          logAudit(resolved.user.user_id, resolved.user.username, "member_removed", "network", netId, targetUid, undefined, netId);
          // #7053 auto-revoke hook #3: member removed from network -> revoke all active personal secret grants in this network.
          const revokedGrants = revokeActiveUserSecretGrantsForUserInNetwork(netId, targetUid, "member_removed");
          if (revokedGrants.length > 0) {
            logAudit(
              resolved.user.user_id,
              resolved.user.username,
              "user_secret_grants_auto_revoked",
              "user",
              targetUid,
              JSON.stringify({ reason: "member_removed", revoked_count: revokedGrants.length, grant_ids: revokedGrants.map((g) => g.grant_id) }),
              getClientIP(req),
              netId,
            );
          }
          closeUserStreamsInNetwork(netId, targetUid);
        }
        return withCors(req, Response.json(result, { status: result.ok ? 200 : 400 }));
      }
      }
    }

    if (url.pathname.match(/^\/api\/networks\/([^/]+)\/invite$/) && req.method === "POST") {
      const token = req.headers.get("Authorization")?.replace("Bearer ", "") || url.searchParams.get("token");
      if (!token) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      const resolved = resolveToken(token);
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "invalid token", ...(tokenRejection(token) ?? {}) }, { status: 401 }));
      if (isNodeCredential(resolved)) return userTokenRequired(req);
      const netId = url.pathname.split("/")[3];
      const callerRole = resolvedCallerNetworkRole(resolved, netId);
      if (!callerRole || !["owner", "admin"].includes(callerRole)) {
        return withCors(req, Response.json({ ok: false, error: "owner/admin required" }, { status: 403 }));
      }
      const body = await req.json() as any;
      const result = createInvite(netId, resolved.user.user_id, body.role || "member", body.max_uses || 1, body.expires_days);
      if (result.ok) logAudit(resolved.user.user_id, resolved.user.username, "invite_created", "network", netId, result.invite_code);
      return withCors(req, Response.json(result));
    }

    if (url.pathname === "/api/networks/join" && req.method === "POST") {
      const token = req.headers.get("Authorization")?.replace("Bearer ", "") || url.searchParams.get("token");
      if (!token) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      const resolved = resolveToken(token);
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "invalid token", ...(tokenRejection(token) ?? {}) }, { status: 401 }));
      if (isNodeCredential(resolved)) return userTokenRequired(req);
      const body = await req.json() as any;
      const result = joinByInvite(body.invite_code, resolved.user.user_id);
      if (result.ok) logAudit(resolved.user.user_id, resolved.user.username, "network_joined", "network", result.network_id, `via invite, role=${result.role}`);
      return withCors(req, Response.json(result, { status: result.ok ? 200 : 400 }));
    }

    // ── 多用户账号:管理员建号 / 列用户 ──
    // POST {username, password, display_name?, email?, network_id?, role?}
    //   Hub 管理员:任意;某网络 owner/admin:只能带上自己管的 network_id(新用户进这个网络)。
    //   新成员默认 agent_access='granted' —— 看不到任何 Agent,等管理员在 agent-grants 里授权。
    // GET  → Hub 管理员:全部用户 + 每人所在网络 / 角色 / agent_access。
    const governance = url.pathname.match(/^\/api\/admin\/users\/([a-zA-Z0-9_-]+)\/(status|reset-password|revoke-sessions)$/);
    if (governance || url.pathname === "/api/admin/auth-settings") {
      const ip = getClientIP(req, server);
      if (!checkRateLimit(`admin-auth:${ip}`, 30)) return withCors(req, Response.json({ ok: false, error: "rate_limited" }, { status: 429 }));
      return withCors(req, await adminAuth(req, requestToken(req, { allowQueryToken: false }), governance, ip, closeTerminals));
    }
    if (url.pathname === "/api/admin/users" && (req.method === "GET" || req.method === "POST")) {
      const token = requestToken(req, { allowQueryToken: false });
      const resolved = token ? resolveToken(token) : null;
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (resolved.networkId) return withCors(req, Response.json({ ok: false, error: "user_token_required" }, { status: 403 }));
      const hubAdmin = resolved.user.role === "admin";
      if (req.method === "GET") {
        if (!hubAdmin) return withCors(req, Response.json({ ok: false, error: "admin required" }, { status: 403 }));
        logAudit(resolved.user.user_id, resolved.user.username, "admin_users_list", "user");
        return withCors(req, Response.json({ ok: true, users: listUsersWithMemberships() }, { headers: { "Cache-Control": "no-store" } }));
      }
      const clientIP = getClientIP(req, server);
      if (!checkRateLimit(`admin-users:${clientIP}`, 30)) {
        return withCors(req, Response.json({ ok: false, error: "too many requests, try again later" }, { status: 429 }));
      }
      let body: any;
      try { body = await req.json(); } catch { return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 })); }
      if (!body || typeof body !== "object" || Array.isArray(body)) return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 }));
      const result = adminCreateUser(body, { userId: resolved.user.user_id, isHubAdmin: hubAdmin });
      if (!result.ok) {
        logAudit(resolved.user.user_id, resolved.user.username, "admin_user_create_denied", "user", undefined,
          JSON.stringify({ username: String(body.username ?? "").slice(0, 50), network_id: body.network_id ?? null, error: result.error }), clientIP);
        return withCors(req, Response.json({ ok: false, error: result.error }, { status: result.status }));
      }
      logAudit(resolved.user.user_id, resolved.user.username, "admin_user_created", "user", result.user.user_id,
        JSON.stringify({ username: result.user.username, membership: result.membership }), clientIP, result.membership?.network_id);
      return withCors(req, Response.json({ ok: true, user: result.user, personal_network_id: result.membership ? null : result.network_id, membership: result.membership }));
    }

    if (url.pathname.startsWith("/api/plan/v1/")) {
      return withCors(req, await handlePlanGatewayRequest({ req, url }));
    }

    if (url.pathname === "/api/plan" || url.pathname.startsWith("/api/plan/") || url.pathname === "/api/admin/plan" || url.pathname.startsWith("/api/admin/plan/")) {
      const planToken = requestToken(req, { allowQueryToken: false });
      return withCors(req, await handlePlanRestRequest({ req, url, rawToken: planToken }));
    }

    if (url.pathname === "/api/admin/cloud" || url.pathname.startsWith("/api/admin/cloud/")) {
      const cloudAdminToken = requestToken(req, { allowQueryToken: false });
      return withCors(req, await handleAdminCloudRequest({ req, url, rawToken: cloudAdminToken, db, resolveToken, isHubAdminCredential }));
    }

    if (url.pathname === "/api/hub/export" || url.pathname === "/api/hub/import") {
      const bundleToken = requestToken(req, { allowQueryToken: false });
      return withCors(req, await handleHubExportImportRequest({
        req,
        url,
        rawToken: bundleToken,
        hubVersion: SERVER_VERSION,
        db,
        resolveToken,
        isHubAdminCredential,
        logAudit,
        clientIP: getClientIP(req, server),
      }));
    }

    // ── V3: Admin APIs (require auth) ──
    if (url.pathname === "/api/users" && req.method === "GET") {
      const token = req.headers.get("Authorization")?.replace("Bearer ", "");
      if (!token) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      const resolved = resolveToken(token);
      if (!isHubAdminCredential(resolved)) {
        return withCors(req, Response.json({ ok: false, error: "admin required" }, { status: 403 }));
      }
      const users = db.all("SELECT user_id, username, display_name, email, role, created_at FROM users ORDER BY created_at");
      return withCors(req, Response.json({ ok: true, users }));
    }

    const netDetailMatch = url.pathname.match(/^\/api\/networks\/([^/]+)$/);
    if (netDetailMatch && req.method === "GET") {
      const token = req.headers.get("Authorization")?.replace("Bearer ", "") || url.searchParams.get("token");
      if (!token) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      const resolved = resolveToken(token);
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "invalid token", ...(tokenRejection(token) ?? {}) }, { status: 401 }));
      const networkId = netDetailMatch[1];
      const network = db.get<any>(`SELECT ${NETWORK_REST_SELECT} FROM networks WHERE network_id = ?1`, networkId);
      if (!network) return withCors(req, Response.json({ ok: false, error: "network not found" }, { status: 404 }));
      // Membership check: must be a member or system admin
      const viewerRole = resolvedCallerNetworkRole(resolved, networkId);
      if (resolved.networkId && resolved.networkId !== networkId) {
        return withCors(req, Response.json({ ok: false, error: "access denied" }, { status: 403 }));
      }
      if (!viewerRole && !isHubAdminCredential(resolved)) {
        return withCors(req, Response.json({ ok: false, error: "access denied" }, { status: 403 }));
      }
      // Get network stats —— 受限成员只数得到授权给他的 Agent 的时间线(#563)。
      const detailScope: RestNetworkScope = resolved.user.role === "admin" || resolved.networkId
        ? { networkId, networkIds: null }
        : resolveRestNetworkScope(networkId, { userId: resolved.user.user_id, networkId: null, username: resolved.user.username }, false);
      const nodeParams: unknown[] = [];
      const nodeCount = db.get<{ cnt: number }>(addAgentNetworkScope("SELECT COUNT(*) as cnt FROM nodes WHERE 1=1", nodeParams, detailScope, { alias: "alias", nodeId: "node_id" }), ...nodeParams);
      const sessionParams: unknown[] = [];
      const sessionCount = db.get<{ cnt: number }>(addAgentNetworkScope("SELECT COUNT(*) as cnt FROM sessions WHERE 1=1", sessionParams, detailScope, { alias: "alias", nodeId: "node_id" }), ...sessionParams);
      const taskParams: unknown[] = [];
      const taskStats = db.all<any>(addAgentTimelineScope("SELECT status, COUNT(*) as count FROM tasks WHERE 1=1", taskParams, detailScope, { from: "from_name", to: "to_name", fromNodeId: "from_node_id", toNodeId: "to_node_id" }) + " GROUP BY status", ...taskParams);
      return withCors(req, Response.json({
        ok: true, network,
        stats: { nodes: nodeCount?.cnt || 0, sessions: sessionCount?.cnt || 0, tasks: taskStats },
      }));
    }

    if (netDetailMatch && req.method === "DELETE") {
      const token = req.headers.get("Authorization")?.replace("Bearer ", "") || url.searchParams.get("token");
      if (!token) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      const resolved = resolveToken(token);
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "invalid token", ...(tokenRejection(token) ?? {}) }, { status: 401 }));
      if (isNodeCredential(resolved)) return userTokenRequired(req);
      // Hub 管理员删别人的网络:同一个资源、同一个动词,只是换一条判据 —— 只允许空网络
      // (计数见 auth.ts adminDeleteEmptyNetwork)。owner 自己删仍走下面原来的路径,行为不变。
      const owner = db.get<{ owner_id: string }>("SELECT owner_id FROM networks WHERE network_id = ?1", netDetailMatch[1]);
      if (owner && owner.owner_id !== resolved.user.user_id && isHubAdminCredential(resolved)) {
        const adminResult = adminDeleteEmptyNetwork(netDetailMatch[1], { files: countNetworkUploads(netDetailMatch[1]) });
        if (!adminResult.ok) {
          return withCors(req, Response.json({ ok: false, error: adminResult.error, counts: adminResult.counts }, { status: adminResult.status }));
        }
        logAudit(resolved.user.user_id, resolved.user.username, "network_deleted", "network", netDetailMatch[1],
          JSON.stringify({ admin_override: true, owner_id: adminResult.owner_id, network_name: adminResult.network_name, cleaned: adminResult.cleaned }),
          getClientIP(req, server), netDetailMatch[1]);
        return withCors(req, Response.json({ ok: true, admin_override: true, cleaned: adminResult.cleaned }));
      }
      const result = deleteNetwork(resolved.user.user_id, netDetailMatch[1]);
      if (result.ok) logAudit(resolved.user.user_id, resolved.user.username, "network_deleted", "network", netDetailMatch[1]);
      return withCors(req, Response.json(result, { status: result.ok ? 200 : 400 }));
    }

    if (netDetailMatch && req.method === "PUT") {
      const token = req.headers.get("Authorization")?.replace("Bearer ", "") || url.searchParams.get("token");
      if (!token) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      const resolved = resolveToken(token);
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "invalid token", ...(tokenRejection(token) ?? {}) }, { status: 401 }));
      if (isNodeCredential(resolved)) return userTokenRequired(req);
      try {
        const body = await req.json() as any;
        if (body.name) {
          const result = renameNetwork(resolved.user.user_id, netDetailMatch[1], body.name);
          if (result.ok) logAudit(resolved.user.user_id, resolved.user.username, "network_renamed", "network", netDetailMatch[1], body.name);
          return withCors(req, Response.json(result, { status: result.ok ? 200 : 400 }));
        }
        return withCors(req, Response.json({ ok: false, error: "name required" }, { status: 400 }));
      } catch (e: any) {
        return withCors(req, Response.json({ ok: false, error: e.message }, { status: 400 }));
      }
    }

    // ── REST: health (public, no auth) ──
    if (url.pathname === "/health") {
      // #473 — /health is ANONYMOUS BY CONTRACT (the central watchdog
      // cron curls it every minute to decide dead-or-alive; adding auth
      // here would blind it — do NOT add requireAuth, do NOT change the
      // 200-with-JSON shape without telling the watchdog owner first).
      // Anonymous callers get AGGREGATES ONLY. The per-key SSE detail
      // (`{networkId}:{alias}` + observer keys) used to be inlined here,
      // which handed any internet stranger the full network id + all
      // agent aliases (95 on the public hub when audited) — that detail
      // now lives behind auth at GET /api/stats/sse.
      // `version` stays: it does help fingerprinting, but ops needs it
      // to verify deploys land, and the tradeoff was accepted in review.
      //
      // #495-followup / f28a6c1b — auth-gated `sse_sessions` restored so
      // the dashboard's own "online" widget can compute per-agent status
      // in one round-trip. Rules:
      //   - anonymous (no valid token): NO sse_sessions field → watchdog
      //     contract untouched, no topology leak (mutation removing this
      //     gate turns the anonymous test RED — see health-redaction.test)
      //   - admin utok_ / legacy master / DEV_OPEN: full sessions map
      //     (parity with /api/stats/sse ops path)
      //   - regular utok_ member: sessions map FILTERED to network_ids
      //     the caller is a member of — safe against the "any account
      //     sees all-network topology" regression the #473 fix closed;
      //     dashboard user proxies with the logged-in user's utok_ so
      //     their own network's aliases surface; strangers' networks do
      //     not
      // 2026-10-31 —— 「200 那一格」原来没有任何 body 判据：ok 恒 true。
      // 于是「活着但降级」与「一切正常」在读数上同形（与 counters.releases 同族）。
      // ⇒ 这里记录读库是否成功，供下面的 status 使用；不改变 200 这个 HTTP 承诺。
      let dbReadable = true;
      let count: { cnt: number } | undefined;
      try {
        count = db.get<{ cnt: number }>("SELECT COUNT(*) as cnt FROM sessions");
      } catch {
        dbReadable = false;
      }
      const sse = getSSEStats();
      // 2026-10-31 —— 查询失败不再拖垮整个 /health（它有 500 兜底，但健康端点不该因附属数据挂掉），
      // 并且让「查失败」与「没有 license 行」在读数上可分（见 license-state.ts）。
      let license: any = null;
      let licenseQueryFailed = false;
      try {
        license = db.get<any>("SELECT type, expires_at FROM licenses LIMIT 1");
      } catch {
        licenseQueryFailed = true;
      }

      // Non-fatal auth probe (no 401 — /health must stay 200 anonymous).
      const healthAuth = resolveRequestAuth(req);
      const healthIsMaster = !healthAuth && isLegacyAuthToken(req);
      const healthIsDevOpen = !healthAuth && !AUTH_TOKEN && DEV_OPEN;
      const healthIsAdmin = !!(healthAuth?.username && db.get<any>(
        "SELECT role FROM users WHERE username = ?1", healthAuth.username,
      )?.role === "admin");

      let scopedSessions: Record<string, number> | undefined;
      if (healthIsMaster || healthIsDevOpen || healthIsAdmin) {
        // Ops parity with /api/stats/sse — full map.
        scopedSessions = sse.sessions;
      } else if (healthAuth?.userId) {
        // Regular authenticated member — filter to networks they belong
        // to. Keys are `{networkId}:{alias}` (or observer keys shaped
        // `\0netobs:{networkId}`); parse the network prefix and keep
        // only entries whose network is in the member's set.
        //
        // 🔴 ntok_ (network-scoped token) MUST be forced to its single
        // bound network (parity with resolveRestNetworkScope L277:
        // `if (authCtx.networkId) return { networkId: authCtx.networkId }`).
        // Falling through to the utok_ union query would return
        // sessions from every network the underlying user belongs to,
        // silently escalating a network-scoped token to a user-scoped
        // token — the exact "认证 ≠ 已授权" mistake this whole change
        // is meant to prevent. Same shape as f28a6c1b root cause; see
        // CR3 audit 4703b0e7.
        const memberNets = new Set<string>(
          healthAuth.networkId
            ? [healthAuth.networkId]  // ntok_ single-network enforce
            : db.all<{ network_id: string }>(
                "SELECT network_id FROM network_members WHERE user_id = ?1",
                healthAuth.userId,
              ).map((r) => r.network_id),
        );
        // 多用户 Agent 权限:键里带着 alias,受限网络整网不出现在这里(与 addNetworkScope 同一 fail-closed 口径)。
        if (!healthAuth.networkId) {
          for (const restricted of restrictedNetworkIds(healthAuth.userId)) memberNets.delete(restricted);
        }
        // If member has no networks at all, keep field present but empty
        // so the dashboard can distinguish "authenticated + none active"
        // from "not authenticated at all".
        const filtered: Record<string, number> = {};
        for (const [key, n] of Object.entries(sse.sessions)) {
          // Observer keys are shape `\0netobs:<networkId>` raw; keyed
          // through `printableKey()` in push.ts, they surface here as
          // the literal string `\\0netobs:<networkId>` (backslash-zero,
          // not NUL byte). Use the shared `PRINTABLE_OBSERVER_KEY_PREFIX`
          // export so this side and the emitter side stay locked to the
          // same literal — CR3 audit 4703b0e7 caught prior check
          // `startsWith("netobs:")` was always false → observer keys
          // silently over-filtered out of member views.
          const isObserver = key.startsWith(PRINTABLE_OBSERVER_KEY_PREFIX);
          const netId = isObserver
            ? key.slice(PRINTABLE_OBSERVER_KEY_PREFIX.length)
            : key.split(":")[0];
          if (memberNets.has(netId)) filtered[key] = n;
        }
        scopedSessions = filtered;
      }
      // healthAuth == null AND no legacy master AND no DEV_OPEN → leave
      // scopedSessions undefined → sse_sessions field omitted entirely
      // (watchdog + arbitrary internet strangers see aggregates only).

      const statusReasons: string[] = [];
      if (!dbReadable) statusReasons.push("db_unreadable");
      if (licenseQueryFailed) statusReasons.push("license_unreadable");
      if (!secretGrantsSchemaHealth.ok) statusReasons.push("secret_grants_schema_degraded");
      if (!vaultSchemaHealth.ok) statusReasons.push("vault_schema_degraded");
      const body: Record<string, unknown> = {
        ok: true,
        // 200 是**承诺**（watchdog 契约），不等于「健康」。健康与否放在 body 里：
        status: statusFromReasons(statusReasons),
        status_reasons: statusReasons,
        version: SERVER_VERSION,
        version_source: SERVER_VERSION_SOURCE,
        // 2026-10-31 —— **version 是部署标签，不是代码指纹**（生产实例：4 分钟内 version 变、
        // buildCommit 一字未变，同 commit 重新打包）。
        // ⇒ 任何以 version 为键的巡检/回滚检测都会假跳或永远不跳。
        // ⇒ 这里把它的角色写进载荷本身，因为**读者不会去查它数的是什么**。
        //    判据：监控/告警/对账只认 buildCommit（本字段鉴权可见）；version 只用于人读。
        version_role: "deployment_label",
        api_version: "v3",
        transport: "streamable-http",
        // 2026-10-31 —— 读库失败时给 null，不给 0。
        // 「0 个会话」与「读不到」在读数上同形，而 0 是一个合法值 ⇒ 它会被当成事实。
        // 兄弟字段 status_reasons 里已有 db_unreadable，两者一起读才构成完整读数。
        sessions_count: count?.cnt ?? null,
        sse_connections: sse.total,
        // #2363 —— MCP 在飞数（只观测）。RSS 与它成正比（≈1.2–1.4 MB/条），
        // 而 `sse_connections` 只反映长连接，看不到“同秒打进来的一批请求”。
        mcp_inflight: getMcpInflightStats().inflight,
        mcp_inflight_peak: getMcpInflightStats().peak,
        // 2026-11-23 —— McpServer 复用池读数（负责人要看命中率）。enabled=false 时 created 只增不复用。
        mcp_server_pool: mcpServerPoolStats(),
        // #2614 —— 事件循环停顿。`mcp_inflight` 只能说明“有多少请求在排队”，
        // 说明不了“服务端为什么卡”。这里给出停顿本身：max_gap_ms 是进程内
        // 单次 tick 的最大间隔（正常 ≈250ms），recent_stalls 保留最近 20 次
        // 超过阈值的停顿（含当时 RSS），用于和内存曲线对齐。
        event_loop: eventLoopStats(),
        // #2571 —— 告警阈值用的「每目标 p99 基线」最近一次刷新（只读聚合：时间/写了几行/现在共几行）。
        // 没有它，「这条告警为什么没报」只能进机器 sqlite 查。
        alert_baselines: aliasBaselineRefreshState(),
        // #2721 —— 最近一次广播（时间/收件人数/批数/耗时）。广播是唯一能一次性唤醒
        // 几百个 agent 的动作；没有这一格，事后只能把停顿记录和聊天记录对时间。
        broadcast: broadcastRecentState(),
        // #2756 —— Hub 自己所在磁盘的水位。
        //
        // 为什么要进 /health：2026-10-28 04:05 我做巡检时才发现根分区已经 95%（剩 28G）——
        // 上一轮清理（85%）之后它只用了一天多就涨回去 10 个点，靠人「偶尔看一眼」
        // 必然会漏。Hub 的 DB、日志、运行时目录都写在这块盘上，写满即生产停摆，
        // 所以这个数字应该和 sessions/stalls 一样随手可见。
        host_disk: redactHomeInPath(hostDiskState()),
        auth: DEV_OPEN ? "dev-open" : "user-token",
        security: DEV_OPEN ? "dev-open" : "secured",
        tmux: TMUX_ENABLED ? "enabled" : "disabled",
        v3_auth: true,
        multi_network: true,
        // 兼容字段：语义不精确（"none" 同时表示「没有行」「type 为空」「查失败」），勿用于判据。
        license: legacyLicenseField(license),
        // 判据请用这个三态：known / absent / unknown(reason)
        license_state: licenseStateOf(license, licenseQueryFailed),
        uptime: Math.floor(process.uptime()),
        // 2026-10-31 —— 把窗口起点显式暴露。
        // 同一响应里的 stall_count / last_stall_at / recent_stalls 以及各 …last_error_at
        // 的观测窗口都只是 [startedAt, now]，重启即归零。
        // 只给 uptime 时读者要自己换算，实际使用中经常被忽略 ⇒
        // “stall_count: 0”于是被读成“从未卡顿”。给出绝对时刻让窗口可被外部计算。
        startedAt: startedAtIso,
        // 2026-10-31 —— 「站位」要可验，但**可读性必须与敏感性配对**。
        //
        // /health 是**匿名**端点（watchdog 契约）。commit sha 对匿名读者等于
        // 「精确告诉外部这是哪一版代码」——本仓是公开仓 ⇒ 等于把已知问题清单指给外人。
        // ⇒ 匿名只回答「有没有构建标识」，**不给是什么**；完整值只给已鉴权者。
        //    与 SSE 明细同一条规则：匿名给聚合、鉴权给明细。
        build_identified: BOOT_GIT_COMMIT !== null,
        // 2026-10-31 —— 常驻的 served_at：让「窗口」有两个时刻戳，而不是只有一个起点。
        //
        // 没有它，读者算速率只能拿**自己的**时钟去减 since ⇒ 偷偷假设了「我的钟和他的钟一致」。
        // 而计数器是这台机器上的累计值 ⇒ 窗口的两端必须在**同一个时钟域**里。
        // 判据：凡是速率/窗口类字段，分子分母各要自己的时刻戳；**被声明的那个永远不算**。
        served_at: new Date().toISOString(),
        // 2026-10-31 —— 内核口径的进程身份：**这一组是判据**（不含单位假设、不会被自报值否决）。
        // 「进程在自报时间上撒谎」不再表现为 null，而是 epoch_agreement=disagree + 差值。
        boot_id: BOOT_KERNEL_START.boot_id,
        pid: BOOT_KERNEL_START.pid,
        proc_start_ticks: BOOT_KERNEL_START.proc_start_ticks,
        kernel_started_at: BOOT_KERNEL_START.kernel_started_at,
        kernel_started_at_note: BOOT_KERNEL_START.kernel_started_at_note,
        // 判据是上面三元组；这两个只是把「内核 vs 自报」的分歧**显式化**，
        // 而不是像原来那样把它折进一个 null（null 会让「算不出来」和「两边打架」同形）。
        clk_tck_assumed: BOOT_KERNEL_START.clk_tck_assumed,
        clk_tck_source: BOOT_KERNEL_START.clk_tck_source,
        // 2026-10-31 —— confirmed 必须报「差多少」并给误差界，否则它会被读成「精确」，
        // 而它只是「在一个没写出来的容差内」。
        clk_tck_delta: CLK_TCK_DELTA,
        kernel_started_at_error_ms: CLK_TCK_ERROR_MS,
        clk_tck_guard_min_suspend_s: CLK_TCK_GUARD_MIN_SUSPEND_S,
        clk_tck_assumed_reason: CLK_TCK_ASSUMED_REASON,
        clk_tck_estimate: CLK_TCK_ESTIMATE,
        host_uptime_s: HOST_UPTIME_S,
        suspend_total_s: BOOT_KERNEL_START.suspend_total_s,
        epoch_agreement: BOOT_KERNEL_START.epoch_agreement,
        epoch_delta_ms: BOOT_KERNEL_START.epoch_delta_ms,
        // 🔴 这一对**属于鉴权投影**（不在 PUBLIC_HEALTH_KEYS 里）：
        //    commit sha 对匿名读者 = 精确告诉外部这是哪一版代码（本仓公开）。
        //    与 git_commit 成对：dirty=true ⇒ 只能写 prod@自称，不能写 prod@<sha>。
        git_commit: BOOT_GIT_COMMIT,
        git_dirty: BOOT_GIT.commit ? BOOT_GIT.dirty : null,
        // 2026-10-31 —— 每个可为 null 的字段都要有一个**能解释它的兄弟字段**。
        // 没有它时，「不是 git 树」「git 不可用」「rev-parse 输出异常」三种成因同形。
        build_identity_note: BOOT_GIT.reason,
        git_identity_root: BOOT_GIT.root_kind,
        // 2026-10-31 —— 拒绝原因计数（与那条日志同一位置 +1，不会漏记）。
        // 🔴 必须带窗口：计数器随进程重启归零，而「归零」与「没有发生」在读数上同值。
        //    所以它和 startedAt 一起读 —— 窗口 = [startedAt, now]。
        //    （历史教训：拿累计值除以 uptime 当速率 ⇒ 分母与分子不独立 ⇒ 刚重启必假阳性。）
        counters: {
          since: startedAtIso,
          task_rejections: taskRejectionCounters(),
          // #3271 —— 「到死都没被取走」按节点分桶。窗口用同一个 since。
          // recent_at 只给闸用（逐条时刻，按节点最多 16 条），不进这个读数，免得读数随节点数膨胀。
          task_expiries_never_consumed: (({ recent_at: _recent, ...rest }) => rest)(neverConsumedExpiryCounters()),
          // #3314 B 类 —— 故意匿名的那两条路由（register / login）没有身份门，
          // 它们的健康度只能从「限流与锁定命中了几次、打到了几个不同来源」读出来。
          // 比值才是有意义的部分：命中数 ≫ 去重数 ⇒ 单点重试；两者接近 ⇒ 换 IP / 撒网。
          // 只给计数与去重数，不给 IP / 用户名的值（集合本身不出进程）。
          auth_abuse: authAbuseSnapshot(),
          // #669 —— 父任务推断的收窄效果：accepted 与两个 rejected 一起看，
          // 否则「收窄了多少」与「收窄没生效」同形（两者都让 7 天失败率下降）。
          parent_infer: parentInferCounters(),
        },
        // 🔴 2026-10-31 —— 上面那个 counters 对象**不在匿名投影里**（PUBLIC_HEALTH_KEYS）。
        //    而 #3271 交付时我把「观察它有没有 fire」写成了 `/health.counters.…` ——
        //    没有 token 的读者看不到它 ⇒ 那条 must-fire 判据**我自己也没法验**。
        //    ⇒ 聚合值走匿名投影：**只给总数与窗口，不给 by_node**（节点名是拓扑，计数不是）。
        //    这也与 sessions_count 同一条取舍：规模可以公开，明细不行。
        task_expiries_never_consumed_total: neverConsumedExpiryCounters().total,
        // #3193 子卡 —— 拒绝计数同一个缺口：原来只在鉴权投影里。聚合给匿名，by_reason 留鉴权。
        task_rejections_total: taskRejectionCounters().total,
        // 窗口的另一端：计数器随进程重启归零，而「归零」与「没有发生」同值 ⇒ 必须配起点。
        counters_since: startedAtIso,
        // #496 — public, stable capability data. Dashboard upload proxies
        // need the Hub's real limits before opening a streaming request;
        // duplicating these constants client-side creates a silent
        // lower-limit drift that the Hub can never observe.
        limits: {
          max_upload_bytes: MAX_UPLOAD_BYTES,
          max_request_content_length: MAX_REQUEST_CONTENT_LENGTH,
        },
        // Public, stable feature flags for REST reads whose own response can't carry them.
        // status_node_id: GET /api/status accepts ?node_id=<id> (one node's rows; with light=1 the
        // row also carries node_id). The /api/status body stays byte-identical without the param, so
        // the flag lives here — agent-nodes already read /health once at boot.
        capabilities: HUB_HEALTH_CAPABILITIES,
      };
      if (scopedSessions !== undefined) body.sse_sessions = scopedSessions;

      // 🔴 投影放在**最外层**：先构全量，再决定给谁。
      //    这样新字段默认落在鉴权侧；只有显式写进 PUBLIC_HEALTH_KEYS 的才匿名可见。
      // 🔴 白名单只作用于**匿名**读者。
      //    任何已鉴权调用者（成员 token / master / admin / dev-open）拿到全量 ——
      //    否则会把「成员可见的 sse_sessions」误伤成匿名投影（我曾这么错过一次）。
      //    安全边界在「有没有身份」，不在「身份多高」。
      //    注意：投影必须调用在**所有字段写完之后**（探针字段是后加的），
      //    所以这里只做一个惰性函数，而不是提前算好一个快照。
      const isAnonymous = !healthAuth && !healthIsMaster && !healthIsDevOpen;
      const shape = (b: Record<string, unknown>) => (isAnonymous ? projectPublicHealth(b) : b);
      // 2026-10-31 —— 「这一次」的判据（探针回显）。
      //
      // /health 恒 200，于是「200」只证明*某处*有个 200：证不了是这台机器、这个进程，
      // 更证不了**是这个请求**。缓存层、前面的代理、上一次运行留下的响应，
      // 都会给出同一个 200 —— 而且失败不会产生空值，它产生的是**上一次的值**。
      //
      // 请求方带一个随机 nonce（`X-Probe-Nonce`），我们原样回显：
      //   响应体里出现这个 nonce ⇔ 这个响应是在**收到这个请求之后**生成的。
      // 这比 `startedAt` 强一格：startedAt 证明「某个实例在答」，nonce 证明「这一次」，
      // 因为缓存不可能为一个**新的** nonce 生成响应。
      //
      // 🔴 只在带该头时追加两个键，默认响应体逐字节不变（那边有键集断言钉着）。
      const probeNonce = probeNonceOf(req);
      if (probeNonce) {
        body.probe_nonce = probeNonce;
        // `served_at` 现在是**常驻**字段（见 base body）：它给的是这个响应生成时的服务端时刻，
        // 与 counters.since / startedAt 同一时钟域 ⇒ 窗口两端可比。
        // 但它仍然**不证明新鲜**：证明“这一次”的是 probe_nonce（缓存不可能为新 nonce 生成响应）。
        // 2026-10-31 —— 「三件套」的第③件：把 nonce 写进**响应之外**的地方。
        //   ① body code      住在响应里（层标识）
        //   ② probe_nonce    住在响应里（本次标识）
        //   ③ 这一行日志      住在响应之外 ⇒ 中间层能伪造响应，伪造不了服务端日志
        // 判据：探针发 nonce（一次性、不复用）⇒ 响应回显 ⇒
        //       `grep -c "probe nonce=<value>" <hub log>` 必须为 **1**。
        //   == 1 ⇒ 这次请求真的到了这个进程；
        //   == 0 ⇒ 响应是别处伪造/伪造不了的日志缺失；
        //   > 1  ⇒ 有人在复用同一个 nonce（重试没换）⇒ 那次读数不可信（见下）。
        // 🔴 nonce 必须一次性：重试要生成新的。复用会让缓存返回上一次的响应，
        //    而那响应里恰好有同一个 nonce ⇒ 会被读成“新鲜”。上面那条 ==1 正是拦它的。
        // 只在带该头时打印，所以日志量与探针次数同阶，不随请求速率增长。
        console.log(`[health] probe nonce=${probeNonce}`);
      }
      // 2026-10-31 —— **单一出口**。
      // 之前是两个 return 各自记得调 shape()（匿名投影）—— 而「必须在所有字段写完之后执行」
      // 的变换，多出口 × 惰性 = 迟早漏：下一个人加第三条出口（比如 degraded 分支）就会裸奔。
      // ⇒ 收敛成一个 return，投影与 header 都在这里做完。
      const healthRes = Response.json(shape(body));
      // 2026-10-31 —— **一律不可缓存**，不只是带 nonce 的那一份。
      //
      // 原来只有 probe_nonce 存在时才设 no-store。而 /health 的每个字段都是「此刻的读数」：
      // 一旦某层做协商缓存返回 304，`startedAt` 会冻结而 `counters` 照涨 ——
      // **那正是 flapping 的假阳性形状**（看起来像「刚重启过」）。
      // ⇒ 探针还必须显式断言 200 而非 304（见 health-redaction 的对应用例）。
      healthRes.headers.set("Cache-Control", "no-store");
      return withCors(req, healthRes);
    }

    // ── REST: ephemeral remote task progress stage push (#6007, memory-only, ZERO DB writes) ──
    // Handled before generic requireAuth/resolveRequestAuth so high-frequency progress updates
    // never execute `UPDATE api_tokens SET last_used_at` on SQLite/PG.
    const taskStageMatch = url.pathname.match(/^\/api\/tasks?\/([^/]+)\/stage$/);
    if (taskStageMatch && req.method === "POST") {
      const rawStageToken = requestToken(req, { allowQueryToken: false });
      if (!rawStageToken) {
        return withCors(req, Response.json({ ok: false, error: "auth_required" }, { status: 401 }));
      }
      const stageAuth = resolveToken(rawStageToken, { touchLastUsed: false });
      if (!stageAuth) {
        const rej = tokenRejection(rawStageToken);
        return withCors(req, Response.json(
          rej ? { ok: false, error: rej.reason, hint: rej.hint } : { ok: false, error: "auth_required" },
          { status: 401 },
        ));
      }
      if (!stageAuth.networkId || !stageAuth.tokenId) {
        return withCors(req, Response.json({ ok: false, error: "node_token_required" }, { status: 403 }));
      }
      const TASK_STAGE_MAX_BODY_BYTES = 4_096;
      const contentLenHeader = Number(req.headers.get("content-length") ?? "");
      if (Number.isFinite(contentLenHeader) && contentLenHeader > TASK_STAGE_MAX_BODY_BYTES) {
        return withCors(req, Response.json({ ok: false, error: "payload_too_large" }, { status: 413 }));
      }
      let body: Record<string, unknown> = {};
      try {
        const rawBody = await req.text();
        if (Buffer.byteLength(rawBody, "utf8") > TASK_STAGE_MAX_BODY_BYTES) {
          return withCors(req, Response.json({ ok: false, error: "payload_too_large" }, { status: 413 }));
        }
        const parsed = JSON.parse(rawBody);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>;
        }
      } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 }));
      }
      let taskId = "";
      try {
        taskId = decodeURIComponent(taskStageMatch[1] ?? "");
      } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_task_id" }, { status: 400 }));
      }
      const outcome = reportTaskStageMemory({
        tokenId: stageAuth.tokenId,
        networkId: stageAuth.networkId,
        nodeToken: Boolean(stageAuth.networkId),
        taskId,
        stage: body.stage,
        detail: body.detail,
        stepCount: body.step_count,
      });
      if (!outcome.ok) {
        return withCors(req, Response.json(
          { ok: false, error: outcome.error, ...(outcome.task_id ? { task_id: outcome.task_id } : {}) },
          { status: outcome.httpStatus },
        ));
      }
      return withCors(req, Response.json({
        ok: true,
        ...(outcome.ignored ? { ignored: true } : {}),
        task_id: outcome.task_id,
        stage: outcome.stage,
        ...(outcome.detail ? { detail: outcome.detail } : {}),
        step_count: outcome.step_count,
        stage_updated_at: outcome.stage_updated_at,
      }));
    }

    // ── #6970 Server-side streaming upload relay (authenticated by single-use 32B ticket) ──
    // Placed before the global requireAuth gate because clients PUT directly to presign.upload.url
    // with empty headers (exact same capability-URL model as S3 presigned PUT; zero utok_/storage token).
    const relayUploadMatch = req.method === "PUT" ? url.pathname.match(UPLOAD_RELAY_PUT_PATH_RE) : null;
    if (relayUploadMatch) {
      const relayReject = (res: Response): Promise<Response> => drainAndEarlyReject(req, res);
      const fileId = relayUploadMatch[1];
      const providedTicket = (url.searchParams.get("ticket") ?? "").trim();
      const acquired = uploadRelayTickets.acquire(fileId, providedTicket);
      if (!acquired.ok) {
        return await relayReject(Response.json({ ok: false, error: acquired.error }, { status: acquired.status }));
      }
      const entry = acquired.entry;

      const rawCl = req.headers.get("content-length");
      if (rawCl !== null) {
        const cl = Number(rawCl);
        if (!Number.isFinite(cl) || !Number.isInteger(cl) || cl < 0) {
          uploadRelayTickets.release(fileId, entry.ticket);
          return await relayReject(Response.json({ ok: false, error: "invalid_content_length" }, { status: 400 }));
        }
        if (cl > entry.expectedSize) {
          uploadRelayTickets.release(fileId, entry.ticket);
          return await relayReject(Response.json(
            { ok: false, error: "payload_too_large", limit_bytes: entry.expectedSize, observed_bytes: cl },
            { status: 413 },
          ));
        }
        if (cl !== entry.expectedSize) {
          uploadRelayTickets.release(fileId, entry.ticket);
          return await relayReject(Response.json(
            { ok: false, error: "size_mismatch", expected_bytes: entry.expectedSize, observed_bytes: cl },
            { status: 400 },
          ));
        }
      }
      if (!req.body) {
        uploadRelayTickets.release(fileId, entry.ticket);
        return await relayReject(Response.json({ ok: false, error: "empty_body" }, { status: 400 }));
      }

      const upstreamHeaders = new Headers(entry.upstreamHeaders);
      upstreamHeaders.set("Content-Length", String(entry.expectedSize));
      if (entry.provider === "modelscope" && !upstreamHeaders.has("Range")) {
        upstreamHeaders.set("Range", "bytes=0-");
      }

      const hasher = createHash("sha256");
      let hasherFinalized = false;
      const finalizeHash = () => {
        if (!hasherFinalized) {
          hasherFinalized = true;
          computedSha256 = hasher.digest("hex");
        }
        return computedSha256;
      };
      let receivedBytes = 0;
      let computedSha256 = "";
      let streamError: "payload_too_large" | "size_mismatch" | "sha256_mismatch" | null = null;
      const upstreamAbort = new AbortController();
      const timeoutTimer = setTimeout(() => upstreamAbort.abort(new Error("relay_upstream_timeout")), 15 * 60 * 1000);
      timeoutTimer.unref?.();

      const reader = req.body.getReader();
      let readerClosed = false;
      const cancelReader = () => {
        if (readerClosed) return;
        readerClosed = true;
        void reader.cancel().catch(() => {});
      };
      const upstreamBody = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) {
              readerClosed = true;
              finalizeHash();
              if (receivedBytes !== entry.expectedSize) {
                streamError = "size_mismatch";
                upstreamAbort.abort();
                controller.close();
                return;
              }
              if (entry.expectedSha256 && computedSha256 !== entry.expectedSha256) {
                streamError = "sha256_mismatch";
                upstreamAbort.abort();
                controller.close();
                return;
              }
              controller.close();
              return;
            }
            if (!value || value.byteLength === 0) return;
            receivedBytes += value.byteLength;
            if (receivedBytes > entry.expectedSize) {
              streamError = "payload_too_large";
              cancelReader();
              upstreamAbort.abort();
              controller.close();
              return;
            }
            hasher.update(value);
            controller.enqueue(value);
          } catch {
            readerClosed = true;
            upstreamAbort.abort();
            try { controller.close(); } catch {}
          }
        },
        cancel() {
          // Do not eagerly cancel req.body here: when upstream responds 200 immediately after
          // receiving Content-Length bytes, we still check reader below for EOF vs trailing bytes.
        },
      });

      let upstreamRes: Response | null = null;
      let upstreamErr: unknown = null;
      try {
        upstreamRes = await safeStorageFetch(entry.upstreamUrl, {
          method: entry.upstreamMethod,
          headers: upstreamHeaders,
          body: upstreamBody,
          signal: upstreamAbort.signal,
        }, { allowLoopback: isStorageLoopbackAllowed() });
      } catch (e) {
        upstreamErr = e;
      } finally {
        clearTimeout(timeoutTimer);
      }

      // If upstream responded 2xx as soon as Content-Length bytes were written (before pull() saw EOF),
      // probe req.body to distinguish clean EOF from trailing oversized bytes and finalize sha256.
      if (!streamError && !readerClosed && !upstreamErr && upstreamRes?.ok) {
        try {
          while (!readerClosed) {
            const { done, value } = await reader.read();
            if (done) {
              readerClosed = true;
              break;
            }
            if (value && value.byteLength > 0) {
              receivedBytes += value.byteLength;
              if (receivedBytes > entry.expectedSize) {
                streamError = "payload_too_large";
                break;
              }
              hasher.update(value);
            }
          }
        } catch {
          readerClosed = true;
        }
      }
      cancelReader();
      if (!streamError && !upstreamErr && upstreamRes?.ok) finalizeHash();

      if (upstreamRes) await upstreamRes.body?.cancel().catch(() => {});

      if (streamError === "payload_too_large") {
        uploadRelayTickets.release(fileId, entry.ticket);
        return await relayReject(Response.json(
          { ok: false, error: "payload_too_large", limit_bytes: entry.expectedSize, observed_bytes: receivedBytes },
          { status: 413 },
        ));
      }
      if (streamError === "size_mismatch") {
        uploadRelayTickets.release(fileId, entry.ticket);
        return await relayReject(Response.json(
          { ok: false, error: "size_mismatch", expected_bytes: entry.expectedSize, observed_bytes: receivedBytes },
          { status: 400 },
        ));
      }
      if (streamError === "sha256_mismatch") {
        uploadRelayTickets.release(fileId, entry.ticket);
        return await relayReject(Response.json(
          { ok: false, error: "sha256_mismatch" },
          { status: 400 },
        ));
      }
      if (upstreamErr) {
        uploadRelayTickets.release(fileId, entry.ticket);
        if (upstreamErr instanceof StorageSsrfError) {
          return await relayReject(Response.json({ ok: false, error: upstreamErr.code, message: upstreamErr.message }, { status: 400 }));
        }
        return await relayReject(Response.json({ ok: false, error: "relay_upstream_failed", message: "Upstream storage relay upload failed" }, { status: 502 }));
      }
      if (!upstreamRes || !upstreamRes.ok) {
        uploadRelayTickets.release(fileId, entry.ticket);
        return await relayReject(Response.json(
          { ok: false, error: "relay_upstream_failed", upstream_status: upstreamRes?.status ?? 0 },
          { status: 502 },
        ));
      }
      if (receivedBytes !== entry.expectedSize) {
        uploadRelayTickets.release(fileId, entry.ticket);
        return await relayReject(Response.json(
          { ok: false, error: "size_mismatch", expected_bytes: entry.expectedSize, observed_bytes: receivedBytes },
          { status: 400 },
        ));
      }
      if (entry.expectedSha256 && computedSha256 !== entry.expectedSha256) {
        uploadRelayTickets.release(fileId, entry.ticket);
        return await relayReject(Response.json(
          { ok: false, error: "sha256_mismatch" },
          { status: 400 },
        ));
      }

      uploadRelayTickets.consume(fileId, entry.ticket);
      const okRes = Response.json({ ok: true, file_id: fileId, size: receivedBytes, sha256: computedSha256 });
      okRes.headers.set("Cache-Control", "no-store");
      return withCors(req, okRes);
    }

    // ── All REST /api endpoints require auth (if token configured) ──
    const authErr = requireAuth(req);
    if (authErr) return withCors(req, authErr);

    // Resolve network scope for REST queries — enforce isolation
    // Token-bound networkId takes precedence (ntok_ → forced), then query param
    const restAuth = resolveRequestAuth(req);
    // Hub 管理员身份只随用户令牌;节点令牌即使由管理员签发也不是管理员(见 isNodeCredential)。
    const isAdmin = !!(restAuth?.username && !restAuth.networkId && db.get<any>("SELECT role FROM users WHERE username = ?1", restAuth.username)?.role === "admin");
    const restScope = resolveRestNetworkScope(url.searchParams.get("network_id"), restAuth, isAdmin);
    // 多用户 Agent 权限:下面凡是读 Agent 数据的查询,受限成员在受限网络里默认拿不到任何行
    // (addNetworkScope fail-closed);逐条审过的路径改用 addAgentNetworkScope / addOwnTrafficScope
    // 按授权放行,人类数据用 addHumanNetworkScope。
    if (restScope.denied) {
      return withCors(req, Response.json({ ok: false, error: restScope.denied }, { status: 403 }));
    }

    // #2969 续 —— REST 写接口白名单：唯一 choke point。
    //
    // 为什么在这里而不是逐条路由：节点令牌的 REST 写面分散在两套判据里
    // （server.ts 的 restNodeDenied + requirements.ts 的 nodeTaskGate）。
    // 逐站点加会变成第三套规则，且漏掉任一处就是「装了一半的安全开关」——
    // 那比没有更危险，因为它会被当成已经收紧了。
    //
    // 三条边界：
    //   · 只对**节点令牌**生效（用户令牌 / daemon 令牌不受影响）
    //   · 只对**写方法**生效：GET 与 SSE 永不经过这里 —— 挡掉 SSE 节点会变聋
    //   · 只在**设置了清单**时生效：NULL = 不限制，与 MCP 工具白名单同构
    if (restAuth?.networkId && WRITE_METHODS.has(req.method)) {
      const restNode = nodeIdentity(restAuth.tokenId, restAuth.networkId);
      if (restNode?.restAllowlist) {
        const label = restRouteLabel(req.method, url.pathname);
        const verdict = restAllowlistVerdict(restNode, label);
        if (verdict && nodeDecide(restNode, label, verdict)) {
          return withCors(req, Response.json(nodePermissionDeniedBody(verdict.reason, label), { status: 403 }));
        }
      }
    }

    const taskQueueMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/queue(\/claim)?$/);
    if (taskQueueMatch && req.method === "POST") {
      const auth = resolveRequestAuth(req, { allowQueryToken: false });
      return withCors(req, await reportTaskQueue(req, taskQueueMatch[1], auth?.tokenId, auth?.networkId, !!taskQueueMatch[2]));
    }

    // #629: only actual user credentials gain lifecycle read metadata. Legacy
    // master/dev-open and network/daemon credentials keep their old surface.
    const lifecycleAuth = resolveRequestAuth(req, { allowQueryToken: false });
    const lifecycleUser = !!lifecycleAuth?.userId && !lifecycleAuth.networkId
      && !requestToken(req, { allowQueryToken: false }).startsWith("ntok_");
    if (url.pathname === "/api/node-lifecycle-requests" && req.method === "GET") {
      if (!lifecycleUser) return withCors(req, Response.json({ ok: false, error: "user_token_required" }, { status: 403 }));
      return withCors(req, lifecycleRequestResponse(url, restScope));
    }
    // Board #654: read-only hand-started adoption candidates. Not a binding.
    if (url.pathname === "/api/adoption-candidates" && req.method === "GET") {
      if (!lifecycleUser || !restAuth?.userId) return withCors(req, Response.json({ ok: false, error: "user_token_required" }, { status: 403 }));
      return withCors(req, Response.json(listAdoptionCandidates(restScope, { userId: restAuth.userId, isAdmin })));
    }

    const sideActor = resolveSideThreadActor(req, resolveRequestAuth(req, { allowQueryToken: false }), isAdmin);
    const nodeCommandActor = sideActor?.kind === "node" && sideActor.boundNodeId && sideActor.boundNetworkId
      ? { tokenId: sideActor.tokenId, networkId: sideActor.boundNetworkId, nodeId: sideActor.boundNodeId }
      : null;
    if (productionSideThreadTransport) {
      const attachmentResponse = await productionSideThreadTransport.attachment(req, url, nodeCommandActor);
      if (attachmentResponse) return withCors(req, attachmentResponse);
      const commandResponse = await productionSideThreadTransport.handle({ req, url, actor: nodeCommandActor });
      if (commandResponse) return withCors(req, commandResponse);
    }

    const sideThreadResponse = await handleSideThreadHttpRequest({
      req,
      url,
      // Durable prompts/results never accept query-string credentials.
      actor: sideActor,
      coordinator: sideThreadCoordinator,
      resolveCapabilityTarget: resolveSideThreadCapabilityTarget,
    });
    if (sideThreadResponse) return withCors(req, sideThreadResponse);

    // RFC-036 owner-gated host schedule edits. This handler independently
    // verifies exact node ownership and node-token binding; network admin is
    // deliberately not an override.
    const requestCredential = requestToken(req);
    const externalScheduleEditResponse = await handleExternalScheduleEditRequest({
      req,
      url,
      auth: restAuth,
      isUserToken: requestCredential.startsWith("utok_"),
      isNodeToken: requestCredential.startsWith("ntok_"),
    });
    if (externalScheduleEditResponse) return withCors(req, externalScheduleEditResponse);

    const sourceResponse = await sessionSourceTransport(req, url);
    if (sourceResponse) return withCors(req, sourceResponse);
    const sessionControlResponse = await nodeSessionControl(req, url);
    if (sessionControlResponse) return withCors(req, sessionControlResponse);

    // Hub-owned scheduled tasks. Dashboard and mobile are management
    // clients only; each occurrence is dispatched as an ordinary task by the
    // scheduler started in startHub(). Node tokens are rejected in the
    // handler so an agent cannot grant itself a persistent execution loop.
    const scheduledResponse = await handleScheduledTaskRequest({
      req,
      url,
      auth: restAuth,
      isAdmin,
      isNodeToken: requestToken(req).startsWith("ntok_"),
      scope: restScope,
    });
    if (scheduledResponse) return withCors(req, scheduledResponse);

    // ── 多用户:人与人私信(同网络两个用户之间;受限成员也可以) ──
    // POST /api/dm {network_id?, to_user_id | to_username, message, attachments?, client_request_id?}
    // GET  /api/dm?network_id=&with=<user_id>[&limit&before]  → 双向会话记录(新的在前)
    // GET  /api/dm/threads?network_id=                       → 每个对方一行 + 未读数
    // 已读沿用 POST /api/messages/ack(私信就是收件人 user_inbox 里的行)。
    // ── RFC-041(#487):节点自己的权限 —— 改模式、看「本来会拦」的报表。只给人(用户令牌)。 ──
    const permModeMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)\/permission-mode$/);
    if (permModeMatch && req.method === "PUT") {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      const delegated = !!restAuth.networkId;
      const permissionCaller = delegated ? nodeIdentity(restAuth.tokenId, restAuth.networkId) : null;
      let body: any;
      try { body = await req.json(); } catch { return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 })); }
      const mode = body?.mode;
      if (!NODE_PERMISSION_MODES.includes(mode)) {
        return withCors(req, Response.json({ ok: false, error: "invalid_permission_mode", message: `mode must be one of ${NODE_PERMISSION_MODES.join(", ")}` }, { status: 400 }));
      }
      const nodeRef = decodeURIComponent(permModeMatch[1]);
      const node = db.get<{ node_id: string; network_id: string | null; owner_user_id: string | null; permission_mode: string | null; created_by_grant_by: string | null }>(
        "SELECT node_id, network_id, owner_user_id, permission_mode, created_by_grant_by FROM nodes WHERE node_id = ?1", nodeRef);
      const role = node?.network_id ? restCallerNetworkRole(restAuth, node.network_id) : null;
      // 看不见这个节点(不在它的网络里)与不存在同一个 404。
      if (!node || !node.network_id || (delegated ? node.network_id !== restAuth.networkId : (!role && !isAdmin))) return withCors(req, Response.json({ ok: false, error: "node_not_found" }, { status: 404 }));
      // 节点主人、网络 owner / admin、Hub 管理员及 #5975 授权人能改;部门负责人和别的成员不能(RFC-041 §2.3 / §2.4)。
      if (delegated) {
        const reason = permissionManagementDenial(permissionCaller, node.network_id, node.node_id)
          ?? (!isPermissionModeTightening(node.permission_mode || "normal", mode) ? "not_tightening" : null);
        if (reason) return withCors(req, Response.json({ ok: false, error: "node_permission_denied", reason }, { status: 403 }));
      } else if (!canRestWriteNodeSecurity(restAuth, node.owner_user_id, role, isAdmin) && !isActiveGrantorHuman(restAuth, node.created_by_grant_by, role, isAdmin)) {
        return withCors(req, Response.json({ ok: false, error: "permission_denied", message: "only the node's owner or a network owner/admin can change its permission mode" }, { status: 403 }));
      }
      const previous = (node.permission_mode || "normal") as NodePermissionMode;
      db.run("UPDATE nodes SET permission_mode = ?1 WHERE node_id = ?2", [mode, node.node_id]);
      logAudit(restAuth.userId, restAuth.username, "node_permission_mode_changed", "node", node.node_id, JSON.stringify({ from: previous, to: mode, ...permissionManagementAudit(permissionCaller) }), getClientIP(req), node.network_id);
      return withCors(req, Response.json({ ok: true, node_id: node.node_id, permission_mode: mode, previous }));
    }
    // #6645 — 通话任务队列轻量只读接口：GET /api/nodes/:nodeId/call-queue
    const nodeCallQueueMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)\/call-queue$/);
    if (nodeCallQueueMatch && req.method === "GET") {
      let nodeRef: string;
      try { nodeRef = decodeURIComponent(nodeCallQueueMatch[1]); } catch { return withCors(req, Response.json({ ok: false, error: "invalid_node_id" }, { status: 400 })); }
      return withCors(req, handleNodeCallQueue({
        nodeId: nodeRef,
        sinceParam: url.searchParams.get("since"),
        auth: restAuth ? { userId: restAuth.userId, networkId: restAuth.networkId, username: restAuth.username, tokenId: restAuth.tokenId } : null,
        isAdmin,
        callerNetworkRole: (networkId) => (restAuth ? restCallerNetworkRole(restAuth, networkId) : null),
      }));
    }
    // 2026-10-31 —— **读侧：这个节点当前用的是哪个 provider / 模型**（#3145 的数据面）。
    // 写侧（切哪个）已有 requestProviderApplication（MCP），但客户端要"显示当前"，需要一个 REST 读口，
    // 否则界面只能显示上次操作的结果——而"上次操作"与"现在生效"不是同一件事。
    const providerSelMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)\/provider-selection$/);
    if (providerSelMatch && req.method === "GET") {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (restAuth.networkId) return userTokenRequired(req);
      const nodeRef = decodeURIComponent(providerSelMatch[1]);
      const node = db.get<{ node_id: string; network_id: string | null }>(
        "SELECT node_id, network_id FROM nodes WHERE node_id = ?1", nodeRef);
      const role = node?.network_id ? restCallerNetworkRole(restAuth, node.network_id) : null;
      if (!node || !node.network_id || (!role && !isAdmin)) {
        // 2026-10-31 —— 外部复核：「当一个选项对应两种修法相反的成因时，它不是选项，是问题的前半句。」
        // 这里 404 同时表示「不存在」与「不在你的可见范围」，两者修法相反（找对节点 vs 申请权限）。
        // 合并是**故意的**（否则可以枚举网络里有哪些节点），所以不能靠 hint 猜一个成因 ——
        // 只能把「这是有意合并的」写进载荷，让前端不臆断。
        return withCors(req, Response.json({
          ok: false, error: "node_not_found",
          note: "不存在，或不在你的可见范围内（两者故意同码，避免枚举）",
        }, { status: 404 }));
      }
      const row = db.get<{ request_id: string; status: string; observed_at: number | null; snapshot_json: string | null; error: string | null }>(
        `SELECT request_id, status, observed_at, snapshot_json, error FROM daemon_provider_snapshots
          WHERE network_id = ?1 AND daemon_node_id = ?2 AND request_id LIKE 'dpa\_%' ESCAPE '\\'
          ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        node.network_id, node.node_id);
      // 三态而不是「有/没有」：从未切换过 / 正在切 / 切失败，界面要给的下一步完全不同。
      //
      // 2026-10-31 —— **兜底不许是最乐观的那一档**：
      // 原来写的是 `… ? "failed" : "applied"`，即任何**没被枚举到**的 status 都会折叠成「已生效」。
      // 而 daemon 侧新增一个状态（取消 / 回滚 / 拼错的 succeeded_）时，界面会读到「切好了」——
      // 这是所有折叠方向里唯一会**主动撒谎**的方向。
      // ⇒ 改成闭集显式映射；不在表里的 status 报 unknown 并把原值带出去（不猜、不美化）。
      // 表本身提到模块作用域并 export：它是**取值域的生产者**，客户端 union 是另一份手写清单，
      // 两者必须能被同一条断言比较（否则「今天同值」永远只是巧合）。
      const state = !row ? "never_switched" : (SELECTION_STATE_BY_STATUS[row.status] ?? "unknown");
      let selection: unknown = null;
      if (row?.snapshot_json) { try { selection = JSON.parse(row.snapshot_json); } catch { selection = null; } }
      return withCors(req, Response.json({
        ok: true,
        node_id: node.node_id,
        state,
        selection,
        revision: (selection as any)?.expected_revision ?? null,
        // #1650 —— 这一列是 **INTEGER（ms epoch）**，不是 hub 那种「不带时区标记的 TEXT」。
        // 棘轮看见「把这一列直接塞进 Date 构造器」会拦下它（形状相同、类型不同），
        // 而**照它的建议改成 parseHubTimestamp 就是错的**：那函数只吃字符串，数字一律返回 null，
        // 于是「有观测时间」会静默变成「从没观测过」。
        // ⇒ 正解是把单位写进名字，让形状自己说清它是 ms。
        observed_at: (() => {
          const observedAtMs = row?.observed_at ?? null;
          // 与原意一致：0 / 缺失都当「没有」。
          return observedAtMs ? new Date(observedAtMs).toISOString() : null;
        })(),
        ...(state === "failed" ? { error: row?.error ?? null } : {}),
        ...(state === "never_switched"
          // 2026-10-31 —— **hint 必须自带动作**（外部复核：互斥选项若需要不同动作才能区分，
          // 「一次动作」就只对其中一部分成立；同理，一句只描述状态的 hint 产不出下一步）。
          // 原来这句只说「显示的是本地默认配置」——读者知道现状，但不知道该做什么。
          ? { hint: "这个节点还没有被切换过 provider，现在显示的是它本地的默认配置（不是 Hub 的读数）。要看 Hub 这份读数，先给节点切一次：POST 同一路由 {revision, selection}，再 GET 回读 state 是否变 applied" }
          : {}),
        ...(state === "unknown"
          ? {
              observed_status: row?.status ?? null,
              hint: "Hub 读到一个它不认识的切换状态；**这不等于已生效**，也不等于失败 —— 去 daemon 侧看这次请求的实际结果",
            }
          : {}),
      }));
    }
    // 2026-10-31 —— **写侧：切这个节点的 provider / 模型**（#3146 的第一个动作面）。
    // 直接复用 requestProviderApplication（校验/授权/加密下发都在那边），
    // 这里只做两件 REST 侧的事：把「切换前是什么」一起回给对方，并给出下一步该看什么。
    if (providerSelMatch && req.method === "POST") {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (restAuth.networkId) return userTokenRequired(req);
      const nodeRef = decodeURIComponent(providerSelMatch[1]);
      const node = db.get<{ node_id: string; network_id: string | null }>(
        "SELECT node_id, network_id FROM nodes WHERE node_id = ?1", nodeRef);
      const role = node?.network_id ? restCallerNetworkRole(restAuth, node.network_id) : null;
      if (!node || !node.network_id || (!role && !isAdmin)) {
        // 同 GET：404 同时表示「不存在」与「不可见」，两者修法相反，合并是故意的 ⇒ 只说明「有意合并」
        return withCors(req, Response.json({
          ok: false, error: "node_not_found",
          note: "不存在，或不在你的可见范围内（两者故意同码，避免枚举）",
        }, { status: 404 }));
      }
      let body: any = null;
      try { body = await req.json(); } catch { return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 })); }
      const revision = Number.isSafeInteger(body?.revision) ? body.revision : NaN;
      if (!Number.isSafeInteger(revision) || revision < 0) {
        return withCors(req, Response.json({ ok: false, error: "invalid_revision", hint: "传节点当前的 config revision；不确定就先 GET 同一路由" }, { status: 400 }));
      }
      // 切换前读数（对照）：没有它，「切成功了吗」只能靠客户端自己记住上一次
      const beforeRow = db.get<{ snapshot_json: string | null }>(
        `SELECT snapshot_json FROM daemon_provider_snapshots
          WHERE network_id = ?1 AND daemon_node_id = ?2 AND request_id LIKE 'dpa\_%' ESCAPE '\\'
          ORDER BY created_at DESC, rowid DESC LIMIT 1`, node.network_id, node.node_id);
      let before: unknown = null;
      if (beforeRow?.snapshot_json) { try { before = JSON.parse(beforeRow.snapshot_json); } catch { before = null; } }

      const applied = requestProviderApplication(
        { userId: restAuth.userId ?? null, isNode: false, networkId: node.network_id },
        node.node_id, revision, body?.selection,
      );
      if (!applied.ok) {
        const status = applied.error === "user_token_required" ? 401
          : applied.error === "provider_admin_required" ? 403
          : applied.error === "daemon_not_found" ? 404
          : applied.error === "application_target_not_bound" ? 400
          : applied.error === "invalid_application" ? 400
          : 409;
        return withCors(req, Response.json({ ...applied, before }, { status }));
      }
      return withCors(req, Response.json({
        ok: true,
        node_id: node.node_id,
        request_id: applied.request_id,
        state: "pending",
        before,               // 切换前（可能为 null = 从未切换过）
        // #1650 —— 同上：`expires_at` 这里是 **number（ms epoch）**，不是 TEXT 列。
        // 放进 `expiresAtMs` 而不是直接塞进 new Date(...)：名字说明单位，棘轮也就不会误拦。
        expires_at: (() => { const expiresAtMs = applied.expires_at; return new Date(expiresAtMs).toISOString(); })(),
        hint: "已排队；用 GET 同一路由回读 state=applied 才算生效（pending 不等于生效）",
      }, { status: 202 }));
    }
    // #2969 后半 —— 接口白名单：PUT /api/nodes/:id/tool-allowlist { tools: string[] | null }
    // 与 peer-allowlist 同一套授权口径。
    const toolAllowMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)\/tool-allowlist$/);
    if (toolAllowMatch && req.method === "PUT") {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (restAuth.networkId) return userTokenRequired(req);
      let body: any;
      try { body = await req.json(); } catch { return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 })); }
      const rawTools = body?.tools;
      if (rawTools !== null && rawTools !== undefined && !Array.isArray(rawTools)) {
        return withCors(req, Response.json({ ok: false, error: "invalid_tools", message: "tools must be an array of MCP tool names, or null" }, { status: 400 }));
      }
      const tools = Array.isArray(rawTools)
        ? rawTools.filter((x: unknown): x is string => typeof x === "string" && x.trim().length > 0).map((x: string) => x.trim())
        : [];
      // #2969 —— 空数组是**歧义的**，直接拒，不猜。
      //
      // 发生过的事：客户端把「[] = 不允许任何工具」做进了界面（PR #1165），
      // 而 Hub 这边 `tools.length ? ... : null` 会把 [] 规范化成 null = **不限制**。
      // 两边语义相反，结果是「用户以为收紧了，系统其实放开了」——比没有这个选项更糟。
      //
      // 三种做法里选了最不含糊的一种：
      //   · 把 [] 当「禁止一切」  → 老客户端「清空」按钮会变成把节点封死，回归风险太大
      //   · 把 [] 当 null（现状） → 界面可以无声地说「全部禁止」而实际全放开，安全洞
      //   · 拒收 []（本实现）     → 调用方当场看到 400 和一句「清空请传 null」，没有静默行为
      if (Array.isArray(rawTools) && tools.length === 0) {
        return withCors(req, Response.json({
          ok: false,
          error: "empty_allowlist_ambiguous",
          message: "send null to clear the allowlist (no restriction); an empty array is ambiguous and is rejected",
        }, { status: 400 }));
      }
      if (tools.length > 500) {
        return withCors(req, Response.json({ ok: false, error: "too_many_tools", message: "at most 500 entries" }, { status: 400 }));
      }
      const nodeRef3 = decodeURIComponent(toolAllowMatch[1]);
      const node3 = db.get<{ node_id: string; network_id: string | null; owner_user_id: string | null; tool_allowlist: string | null; created_by_grant_by: string | null }>(
        "SELECT node_id, network_id, owner_user_id, tool_allowlist, created_by_grant_by FROM nodes WHERE node_id = ?1", nodeRef3);
      const role3 = node3?.network_id ? restCallerNetworkRole(restAuth, node3.network_id) : null;
      if (!node3 || !node3.network_id || (!role3 && !isAdmin)) return withCors(req, Response.json({ ok: false, error: "node_not_found" }, { status: 404 }));
      if (!canRestWriteNodeSecurity(restAuth, node3.owner_user_id, role3, isAdmin) && !isActiveGrantorHuman(restAuth, node3.created_by_grant_by, role3, isAdmin)) {
        return withCors(req, Response.json({ ok: false, error: "permission_denied", message: "only the node's owner or a network owner/admin can change its tool allowlist" }, { status: 403 }));
      }
      const nextTools = tools.length ? JSON.stringify(tools) : null;
      db.run("UPDATE nodes SET tool_allowlist = ?1 WHERE node_id = ?2", [nextTools, node3.node_id]);
      logAudit(restAuth.userId, restAuth.username, "node_tool_allowlist_changed", "node", node3.node_id, JSON.stringify({ from: node3.tool_allowlist, to: nextTools }), getClientIP(req), node3.network_id);
      return withCors(req, Response.json({ ok: true, node_id: node3.node_id, tools: tools.length ? tools : null }));
    }
    // #2969 续 —— REST 写接口白名单：PUT /api/nodes/:id/rest-allowlist { routes: string[] | null }
    // 与 tool-allowlist 同一套授权口径与空数组语义（拒收 []，清空请传 null）。
    const restAllowMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)\/rest-allowlist$/);
    if (restAllowMatch && req.method === "PUT") {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (restAuth.networkId) return userTokenRequired(req);
      let body: any;
      try { body = await req.json(); } catch { return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 })); }
      const rawRoutes = body?.routes;
      if (rawRoutes !== null && rawRoutes !== undefined && !Array.isArray(rawRoutes)) {
        return withCors(req, Response.json({ ok: false, error: "invalid_routes", message: "routes must be an array of route labels like \"POST /api/task\", or null" }, { status: 400 }));
      }
      const routes = Array.isArray(rawRoutes)
        ? rawRoutes.filter((x: unknown): x is string => typeof x === "string" && x.trim().length > 0).map((x: string) => x.trim())
        : [];
      if (Array.isArray(rawRoutes) && routes.length === 0) {
        return withCors(req, Response.json({ ok: false, error: "empty_allowlist_ambiguous", message: "send null to clear the allowlist (no restriction); an empty array is ambiguous and is rejected" }, { status: 400 }));
      }
      if (routes.length > 200) {
        return withCors(req, Response.json({ ok: false, error: "too_many_routes", message: "at most 200 entries" }, { status: 400 }));
      }
      const nodeRef4 = decodeURIComponent(restAllowMatch[1]);
      const node4 = db.get<{ node_id: string; network_id: string | null; owner_user_id: string | null; rest_allowlist: string | null; created_by_grant_by: string | null }>(
        "SELECT node_id, network_id, owner_user_id, rest_allowlist, created_by_grant_by FROM nodes WHERE node_id = ?1", nodeRef4);
      const role4 = node4?.network_id ? restCallerNetworkRole(restAuth, node4.network_id) : null;
      if (!node4 || !node4.network_id || (!role4 && !isAdmin)) return withCors(req, Response.json({ ok: false, error: "node_not_found" }, { status: 404 }));
      if (!canRestWriteNodeSecurity(restAuth, node4.owner_user_id, role4, isAdmin) && !isActiveGrantorHuman(restAuth, node4.created_by_grant_by, role4, isAdmin)) {
        return withCors(req, Response.json({ ok: false, error: "permission_denied", message: "only the node's owner or a network owner/admin can change its REST allowlist" }, { status: 403 }));
      }
      const nextRoutes = routes.length ? JSON.stringify(routes) : null;
      db.run("UPDATE nodes SET rest_allowlist = ?1 WHERE node_id = ?2", [nextRoutes, node4.node_id]);
      logAudit(restAuth.userId, restAuth.username, "node_rest_allowlist_changed", "node", node4.node_id, JSON.stringify({ from: node4.rest_allowlist, to: nextRoutes }), getClientIP(req), node4.network_id);
      return withCors(req, Response.json({ ok: true, node_id: node4.node_id, routes: routes.length ? routes : null }));
    }

    // #2969 —— 节点级对端白名单：PUT /api/nodes/:id/peer-allowlist { peers: string[] | null }
    // 与 permission-mode 同一套授权口径（用户令牌 + 节点主人 / 网络 owner·admin / Hub 管理员）。
    // peers 为 null 或空数组 ⇒ 清空（不限制），与「没有这一列」等价。
    const peerAllowMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)\/peer-allowlist$/);
    if (peerAllowMatch && req.method === "PUT") {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (restAuth.networkId) return userTokenRequired(req);
      let body: any;
      try { body = await req.json(); } catch { return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 })); }
      const rawPeers = body?.peers;
      if (rawPeers !== null && rawPeers !== undefined && !Array.isArray(rawPeers)) {
        return withCors(req, Response.json({ ok: false, error: "invalid_peers", message: "peers must be an array of alias/node_id strings, or null" }, { status: 400 }));
      }
      const peers = Array.isArray(rawPeers)
        ? rawPeers.filter((x: unknown): x is string => typeof x === "string" && x.trim().length > 0).map((x: string) => x.trim())
        : [];
      // 同 tool-allowlist：空数组歧义，拒收；清空请传 null。
      if (Array.isArray(rawPeers) && peers.length === 0) {
        return withCors(req, Response.json({
          ok: false,
          error: "empty_allowlist_ambiguous",
          message: "send null to clear the allowlist (no restriction); an empty array is ambiguous and is rejected",
        }, { status: 400 }));
      }
      if (peers.length > 200) {
        return withCors(req, Response.json({ ok: false, error: "too_many_peers", message: "at most 200 entries" }, { status: 400 }));
      }
      const nodeRef2 = decodeURIComponent(peerAllowMatch[1]);
      const node2 = db.get<{ node_id: string; network_id: string | null; owner_user_id: string | null; peer_allowlist: string | null; created_by_grant_by: string | null }>(
        "SELECT node_id, network_id, owner_user_id, peer_allowlist, created_by_grant_by FROM nodes WHERE node_id = ?1", nodeRef2);
      const role2 = node2?.network_id ? restCallerNetworkRole(restAuth, node2.network_id) : null;
      if (!node2 || !node2.network_id || (!role2 && !isAdmin)) return withCors(req, Response.json({ ok: false, error: "node_not_found" }, { status: 404 }));
      if (!canRestWriteNodeSecurity(restAuth, node2.owner_user_id, role2, isAdmin) && !isActiveGrantorHuman(restAuth, node2.created_by_grant_by, role2, isAdmin)) {
        return withCors(req, Response.json({ ok: false, error: "permission_denied", message: "only the node's owner or a network owner/admin can change its peer allowlist" }, { status: 403 }));
      }
      const nextValue = peers.length ? JSON.stringify(peers) : null;
      db.run("UPDATE nodes SET peer_allowlist = ?1 WHERE node_id = ?2", [nextValue, node2.node_id]);
      logAudit(restAuth.userId, restAuth.username, "node_peer_allowlist_changed", "node", node2.node_id, JSON.stringify({ from: node2.peer_allowlist, to: nextValue }), getClientIP(req), node2.network_id);
      return withCors(req, Response.json({ ok: true, node_id: node2.node_id, peers: peers.length ? peers : null }));
    }
    // 节点管理授权（node-grants.ts）：GET / PUT /api/nodes/:id/grants { grants: [{capability, scope_kind, scope_id, level}] }
    // 读：本网络成员。写：网络 owner / admin、Hub 管理员可授任意范围；部门负责人只能授自己负责子树里的
    // department / node 范围。**节点主人不行**（否则任何成员都能给自己的节点授全网的权）。PUT 是整份替换，[] 清空。
    const nodeGrantsMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)\/grants$/);
    if (nodeGrantsMatch && (req.method === "GET" || req.method === "PUT")) {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (restAuth.networkId) return userTokenRequired(req);
      const ref = decodeURIComponent(nodeGrantsMatch[1]);
      const gnode = db.get<{ node_id: string; network_id: string | null }>("SELECT node_id, network_id FROM nodes WHERE node_id = ?1", ref);
      const grole = gnode?.network_id ? restCallerNetworkRole(restAuth, gnode.network_id) : null;
      if (!gnode || !gnode.network_id || (!grole && !isAdmin)) return withCors(req, Response.json({ ok: false, error: "node_not_found" }, { status: 404 }));
      if (req.method === "GET") {
        return withCors(req, Response.json({ ok: true, node_id: gnode.node_id, grants: listNodeGrants(gnode.network_id, gnode.node_id), capabilities: GRANT_CAPABILITIES }));
      }
      let body: any;
      try { body = await req.json(); } catch { return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 })); }
      const parsed = parseNodeGrants(gnode.network_id, body?.grants);
      if (!parsed.ok) return withCors(req, Response.json(parsed, { status: parsed.error.endsWith("_not_found") ? 404 : 400 }));
      const fullAdmin = isAdmin || grole === "owner" || grole === "admin";
      if (!fullAdmin) {
        const managed = new Set(managedDepartmentIds(gnode.network_id, restAuth.userId).flatMap(d => [...departmentSubtree(gnode.network_id!, d)]));
        const before = listNodeGrants(gnode.network_id, gnode.node_id);
        // 负责人改的是整份名单：名单里不在他管辖内的旧授权必须原样保留，新增 / 删除的都得在他的子树里。
        const outside = (g: { scope_kind: string; scope_id: string }) => !grantsWithinManaged(gnode.network_id!, [g as any], managed);
        const keptOutside = before.filter(outside).every(b => parsed.grants.some(g => g.capability === b.capability && g.scope_kind === b.scope_kind && g.scope_id === b.scope_id && g.level === b.level));
        const addedOutside = parsed.grants.filter(outside).some(g => !before.some(b => b.capability === g.capability && b.scope_kind === g.scope_kind && b.scope_id === g.scope_id && b.level === g.level));
        if (!managed.size || !keptOutside || addedOutside) {
          return withCors(req, Response.json({ ok: false, error: "permission_denied", message: "only network owners/admins can grant network-wide access; department heads can grant within the departments they lead" }, { status: 403 }));
        }
      }
      const before = listNodeGrants(gnode.network_id, gnode.node_id);
      replaceNodeGrants(gnode.network_id, gnode.node_id, parsed.grants, restAuth.userId);
      logAudit(restAuth.userId, restAuth.username, "node_grants_changed", "node", gnode.node_id,
        JSON.stringify({ from: before.map(({ capability, scope_kind, scope_id, level }) => ({ capability, scope_kind, scope_id, level })), to: parsed.grants }), getClientIP(req), gnode.network_id);
      return withCors(req, Response.json({ ok: true, node_id: gnode.node_id, grants: listNodeGrants(gnode.network_id, gnode.node_id) }));
    }
    // #5975 红线 ④：人类只读审计接口 —— 在节点详情/事件日志查看该节点的代理建/启/停/删审计记录。
    const nodeLifecycleAuditMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)\/lifecycle-audit$/);
    if (nodeLifecycleAuditMatch && req.method === "GET") {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (restAuth.networkId) return userTokenRequired(req);
      const ref = decodeURIComponent(nodeLifecycleAuditMatch[1]);
      const anode = db.get<{ node_id: string; network_id: string | null; department_id: string | null; owner_user_id: string | null; created_by_grant_by: string | null }>(
        "SELECT node_id, network_id, department_id, owner_user_id, created_by_grant_by FROM nodes WHERE node_id = ?1", ref,
      );
      const arole = anode?.network_id ? restCallerNetworkRole(restAuth, anode.network_id) : null;
      if (!anode || !anode.network_id || (!arole && !isAdmin)) {
        return withCors(req, Response.json({ ok: false, error: "node_not_found" }, { status: 404 }));
      }
      const fullAdmin = isAdmin || arole === "owner" || arole === "admin";
      const isNodeStakeholder = (!!anode.owner_user_id && anode.owner_user_id === restAuth.userId)
        || (!!anode.created_by_grant_by && anode.created_by_grant_by === restAuth.userId);
      let inManagedDept = false;
      if (!fullAdmin && !isNodeStakeholder && anode.department_id) {
        const managed = new Set(managedDepartmentIds(anode.network_id, restAuth.userId).flatMap(d => [...departmentSubtree(anode.network_id!, d)]));
        inManagedDept = managed.has(anode.department_id);
      }
      if (!fullAdmin && !isNodeStakeholder && !inManagedDept) {
        return withCors(req, Response.json({ ok: false, error: "permission_denied", message: "only network owners/admins, department heads, or the node owner/grantor can read lifecycle audit logs" }, { status: 403 }));
      }
      const limit = Number(url.searchParams.get("limit")) || 50;
      const audits = listNodeLifecycleAudit({ networkId: anode.network_id, nodeId: anode.node_id, limit });
      return withCors(req, Response.json({ ok: true, node_id: anode.node_id, network_id: anode.network_id, audits, count: audits.length }));
    }
    if (url.pathname === "/api/node-lifecycle-audit" && req.method === "GET") {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (restAuth.networkId) return userTokenRequired(req);
      const netId = url.searchParams.get("network_id")?.trim() || singleNetworkId(restScope);
      if (!netId) {
        return withCors(req, Response.json({ ok: false, error: "network_id_required", message: "pass network_id explicitly" }, { status: 400 }));
      }
      const arole = restCallerNetworkRole(restAuth, netId);
      if (!arole && !isAdmin) {
        return withCors(req, Response.json({ ok: false, error: "access_denied" }, { status: 403 }));
      }
      const fullAdmin = isAdmin || arole === "owner" || arole === "admin";
      let allowedDepartments: Set<string> | null = null;
      if (!fullAdmin) {
        const managed = new Set(managedDepartmentIds(netId, restAuth.userId).flatMap(d => [...departmentSubtree(netId, d)]));
        if (managed.size === 0) {
          return withCors(req, Response.json({ ok: false, error: "permission_denied", message: "only network owners/admins or department heads can read network lifecycle audit logs" }, { status: 403 }));
        }
        allowedDepartments = managed;
      }
      const filterNodeId = url.searchParams.get("node_id")?.trim() || null;
      const limit = Number(url.searchParams.get("limit")) || 50;
      const audits = listNodeLifecycleAudit({ networkId: netId, nodeId: filterNodeId, limit, allowedDepartments });
      return withCors(req, Response.json({ ok: true, network_id: netId, audits, count: audits.length }));
    }
    // 人的范围管理授权（#3665，admin 2026-11-21）：GET / PUT /api/users/:user_id/grants
    //   body { grants: [{capability:'manage_nodes', scope_kind:'network'|'department', scope_id, level:'read'|'edit'}] } —— 整份替换
    // 谁能授：network owner/admin 任意范围；部门负责人只能授自己子树内的 department，不能授 network（接口层强制）。
    const userGrantsMatch = url.pathname.match(/^\/api\/users\/([^/]+)\/grants$/);
    if (userGrantsMatch && (req.method === "GET" || req.method === "PUT")) {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (restAuth.networkId) return userTokenRequired(req);
      const netId = singleNetworkId(restScope);
      if (!netId) return withCors(req, Response.json({ ok: false, error: "network_id_required" }, { status: 400 }));
      const targetUserId = decodeURIComponent(userGrantsMatch[1]);
      if (!getUserNetworkRole(targetUserId, netId) && !isAdmin) {
        return withCors(req, Response.json({ ok: false, error: "user_not_found" }, { status: 404 }));
      }
      if (req.method === "GET") {
        return withCors(req, Response.json({
          ok: true, user_id: targetUserId, grants: listUserGrants(netId, targetUserId),
          capabilities: USER_GRANT_CAPABILITIES, scopes: USER_GRANT_SCOPES, levels: USER_GRANT_LEVELS,
        }));
      }
      const actorRole = restCallerNetworkRole(restAuth, netId);
      const actorManaged = new Set(managedDepartmentIds(netId, restAuth.userId).flatMap(d => [...departmentSubtree(netId, d)]));
      let body: any;
      try { body = await req.json(); } catch { return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 })); }
      const raw = Array.isArray(body?.grants) ? body.grants : null;
      if (!raw) return withCors(req, Response.json({ ok: false, error: "invalid_grants" }, { status: 400 }));
      const next: Array<{ capability: string; scope_kind: string; scope_id: string; level: string }> = [];
      for (const g of raw) {
        const capability = String(g?.capability ?? "");
        const scopeKind = String(g?.scope_kind ?? "");
        const scopeId = String(g?.scope_id ?? "").trim();
        const level = String(g?.level ?? "");
        if (!(USER_GRANT_CAPABILITIES as readonly string[]).includes(capability)) return withCors(req, Response.json({ ok: false, error: "invalid_capability" }, { status: 400 }));
        if (!(USER_GRANT_SCOPES as readonly string[]).includes(scopeKind)) return withCors(req, Response.json({ ok: false, error: "invalid_scope" }, { status: 400 }));
        if (!(USER_GRANT_LEVELS as readonly string[]).includes(level)) return withCors(req, Response.json({ ok: false, error: "invalid_level" }, { status: 400 }));
        if (scopeKind === "department") {
          if (!scopeId) return withCors(req, Response.json({ ok: false, error: "scope_id_required" }, { status: 400 }));
          if (!db.get("SELECT 1 AS x FROM network_departments WHERE network_id = ?1 AND department_id = ?2", [netId, scopeId])) {
            return withCors(req, Response.json({ ok: false, error: "department_not_found" }, { status: 404 }));
          }
        }
        const verdict = canGrantUserScope({ actorRole, actorManagedDeptIds: actorManaged, scopeKind, scopeId });
        if (!verdict.ok && !isAdmin) {
          return withCors(req, Response.json({ ok: false, error: "permission_denied", message: "only network owners/admins can grant network-wide access; department heads can grant within the departments they lead" }, { status: 403 }));
        }
        next.push({ capability, scope_kind: scopeKind, scope_id: scopeKind === "network" ? "" : scopeId, level });
      }
      const before = listUserGrants(netId, targetUserId);
      db.transaction(() => {
        db.run("DELETE FROM user_grants WHERE network_id = ?1 AND user_id = ?2", [netId, targetUserId]);
        for (const g of next) {
          setUserGrant({ networkId: netId, userId: targetUserId, capability: g.capability, scopeKind: g.scope_kind, scopeId: g.scope_id, level: g.level, grantedBy: restAuth.userId ?? null });
        }
      });
      logAudit(restAuth.userId, restAuth.username, "user_grants_changed", "user", targetUserId,
        JSON.stringify({ before, after: next }), getClientIP(req), netId);
      return withCors(req, Response.json({ ok: true, user_id: targetUserId, grants: listUserGrants(netId, targetUserId) }));
    }

    // 收件白名单：PUT /api/nodes/:id/inbox-allowlist { senders: string[] | null }
    // 与 peer-allowlist 同一套授权、审计与空数组语义（拒收 []，清空请传 null）。
    // 条目语法与发件人匹配规则见 node-permissions.ts「收件白名单」。
    const inboxAllowMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)\/inbox-allowlist$/);
    if (inboxAllowMatch && req.method === "PUT") {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      const delegated = !!restAuth.networkId;
      const permissionCaller = delegated ? nodeIdentity(restAuth.tokenId, restAuth.networkId) : null;
      let body: any;
      try { body = await req.json(); } catch { return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 })); }
      const rawSenders = body?.senders;
      if (rawSenders !== null && rawSenders !== undefined && !Array.isArray(rawSenders)) {
        return withCors(req, Response.json({ ok: false, error: "invalid_senders", message: "senders must be an array of alias / node_id / user:<username> strings, or null" }, { status: 400 }));
      }
      const senders = Array.isArray(rawSenders)
        ? rawSenders.filter((x: unknown): x is string => typeof x === "string" && x.trim().length > 0).map((x: string) => x.trim())
        : [];
      if (Array.isArray(rawSenders) && senders.length === 0) {
        return withCors(req, Response.json({
          ok: false,
          error: "empty_allowlist_ambiguous",
          message: "send null to clear the allowlist (no restriction); an empty array is ambiguous and is rejected",
        }, { status: 400 }));
      }
      if (senders.length > 200) {
        return withCors(req, Response.json({ ok: false, error: "too_many_senders", message: "at most 200 entries" }, { status: 400 }));
      }
      const nodeRef5 = decodeURIComponent(inboxAllowMatch[1]);
      const node5 = db.get<{ node_id: string; network_id: string | null; owner_user_id: string | null; inbox_allowlist: string | null; created_by_grant_by: string | null }>(
        "SELECT node_id, network_id, owner_user_id, inbox_allowlist, created_by_grant_by FROM nodes WHERE node_id = ?1", nodeRef5);
      const role5 = node5?.network_id ? restCallerNetworkRole(restAuth, node5.network_id) : null;
      if (!node5 || !node5.network_id || (delegated ? node5.network_id !== restAuth.networkId : (!role5 && !isAdmin))) return withCors(req, Response.json({ ok: false, error: "node_not_found" }, { status: 404 }));
      if (delegated) {
        const reason = permissionManagementDenial(permissionCaller, node5.network_id, node5.node_id)
          ?? (!isInboxTightening(normalizePeerAllowlist(node5.inbox_allowlist), senders.length ? senders : null) ? "not_tightening" : null);
        if (reason) return withCors(req, Response.json({ ok: false, error: "node_permission_denied", reason }, { status: 403 }));
      } else if (!canRestWriteNodeSecurity(restAuth, node5.owner_user_id, role5, isAdmin) && !isActiveGrantorHuman(restAuth, node5.created_by_grant_by, role5, isAdmin)) {
        return withCors(req, Response.json({ ok: false, error: "permission_denied", message: "only the node's owner or a network owner/admin can change its inbox allowlist" }, { status: 403 }));
      }
      const nextSenders = senders.length ? JSON.stringify(senders) : null;
      db.run("UPDATE nodes SET inbox_allowlist = ?1 WHERE node_id = ?2", [nextSenders, node5.node_id]);
      logAudit(restAuth.userId, restAuth.username, "node_inbox_allowlist_changed", "node", node5.node_id, JSON.stringify({ from: node5.inbox_allowlist, to: nextSenders, ...permissionManagementAudit(permissionCaller) }), getClientIP(req), node5.network_id);
      // #7053 auto-revoke hook #1: node inbox widened (no longer strictly private to owner) -> revoke all active personal secret grants on this node.
      const ownerRow5 = node5.owner_user_id
        ? db.get<{ username: string | null }>("SELECT username FROM users WHERE user_id = ?1", node5.owner_user_id)
        : null;
      const stillPrivateToOwner = Boolean(
        node5.owner_user_id && isNodePrivateToOwner(nextSenders, { userId: node5.owner_user_id, username: ownerRow5?.username ?? null }),
      );
      if (!stillPrivateToOwner) {
        const revokedGrants = revokeActiveUserSecretGrantsForNode(node5.network_id, node5.node_id, "node_shared");
        if (revokedGrants.length > 0) {
          logAudit(
            restAuth.userId,
            restAuth.username,
            "user_secret_grants_auto_revoked",
            "node",
            node5.node_id,
            JSON.stringify({ reason: "node_shared", revoked_count: revokedGrants.length, grant_ids: revokedGrants.map((g) => g.grant_id) }),
            getClientIP(req),
            node5.network_id,
          );
        }
      }
      return withCors(req, Response.json({ ok: true, node_id: node5.node_id, senders: senders.length ? senders : null }));
    }
    // #7046 —— 指派/清空节点人类负责人：PUT /api/nodes/:id/owner { owner_user_id: string | null }
    // 仅人类令牌且为该节点所属网络 owner / admin（或 Hub isAdmin）可调；若 admin 被 user_grants 收窄到部门，
    // 需满足 canUserManageNode(scope, node.department_id)。允许指派给同网 owner / admin / member，拒绝 readonly/viewer。
    const nodeOwnerMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)\/owner$/);
    if (nodeOwnerMatch && req.method === "PUT") {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (restAuth.networkId) return userTokenRequired(req);
      let nodeRefOwner: string;
      try { nodeRefOwner = decodeURIComponent(nodeOwnerMatch[1]); } catch { return withCors(req, Response.json({ ok: false, error: "invalid_node_id" }, { status: 400 })); }
      let body: any;
      try { body = await req.json(); } catch { return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 })); }
      if (!body || typeof body !== "object" || Array.isArray(body) || !Object.prototype.hasOwnProperty.call(body, "owner_user_id")) {
        return withCors(req, Response.json({ ok: false, error: "invalid_owner_user_id", message: "owner_user_id must be a non-empty string or null" }, { status: 400 }));
      }
      const rawOwner = body.owner_user_id;
      let nextOwner: string | null;
      if (rawOwner === null) {
        nextOwner = null;
      } else if (typeof rawOwner === "string" && rawOwner.trim().length > 0) {
        nextOwner = rawOwner.trim();
      } else {
        return withCors(req, Response.json({ ok: false, error: "invalid_owner_user_id", message: "owner_user_id must be a non-empty string or null" }, { status: 400 }));
      }
      const requestedNetId = url.searchParams.get("network_id")?.trim() || null;
      const targetNode = db.get<{
        node_id: string;
        network_id: string | null;
        owner_user_id: string | null;
        department_id: string | null;
        lifecycle_state: string | null;
      }>(
        "SELECT node_id, network_id, owner_user_id, department_id, lifecycle_state FROM nodes WHERE node_id = ?1",
        nodeRefOwner,
      );
      if (!targetNode || !targetNode.network_id || targetNode.lifecycle_state === "deleted" || (requestedNetId && requestedNetId !== targetNode.network_id)) {
        return withCors(req, Response.json({ ok: false, error: "node_not_found" }, { status: 404 }));
      }
      const callerRole = restCallerNetworkRole(restAuth, targetNode.network_id);
      if (!callerRole && !isAdmin) {
        return withCors(req, Response.json({ ok: false, error: "node_not_found" }, { status: 404 }));
      }
      if (!isAdmin && callerRole !== "owner" && callerRole !== "admin") {
        return withCors(req, Response.json({ ok: false, error: "permission_denied", message: "only a network owner or admin can assign a node owner" }, { status: 403 }));
      }
      if (!isAdmin && callerRole === "admin") {
        const scope = userManageScope(targetNode.network_id, restAuth.userId);
        if (!canUserManageNode(scope, targetNode.department_id ?? null)) {
          return withCors(req, Response.json({ ok: false, error: "out_of_scope", message: "this node is outside the departments you manage" }, { status: 403 }));
        }
      }
      if (nextOwner !== null) {
        const targetRole = getUserNetworkRole(nextOwner, targetNode.network_id);
        if (!targetRole) {
          return withCors(req, Response.json({ ok: false, error: "user_not_found", message: "target user is not a member of this network" }, { status: 404 }));
        }
        if (targetRole === "viewer" || targetRole === "readonly" || !["owner", "admin", "member"].includes(targetRole)) {
          return withCors(req, Response.json({ ok: false, error: "owner_cannot_be_readonly", message: "read-only members cannot be assigned as node owner" }, { status: 400 }));
        }
      }
      const previousOwner = targetNode.owner_user_id ?? null;
      db.run(
        "UPDATE nodes SET owner_user_id = ?1, updated_at = datetime('now') WHERE node_id = ?2 AND network_id = ?3",
        [nextOwner, targetNode.node_id, targetNode.network_id],
      );
      invalidateStatusReadCache();
      logAudit(
        restAuth.userId,
        restAuth.username,
        "node_owner_changed",
        "node",
        targetNode.node_id,
        JSON.stringify({ from: previousOwner, to: nextOwner }),
        getClientIP(req),
        targetNode.network_id,
      );
      // #7053 auto-revoke hook #2: node owner changed or cleared -> revoke previous owner's active personal secret grants on this node.
      if (previousOwner && previousOwner !== nextOwner) {
        const revokedGrants = revokeActiveUserSecretGrantsForUserNode(
          targetNode.network_id,
          previousOwner,
          targetNode.node_id,
          "owner_changed",
        );
        if (revokedGrants.length > 0) {
          logAudit(
            restAuth.userId,
            restAuth.username,
            "user_secret_grants_auto_revoked",
            "node",
            targetNode.node_id,
            JSON.stringify({
              reason: "owner_changed",
              previous_owner: previousOwner,
              next_owner: nextOwner,
              revoked_count: revokedGrants.length,
              grant_ids: revokedGrants.map((g) => g.grant_id),
            }),
            getClientIP(req),
            targetNode.network_id,
          );
        }
      }
      return withCors(req, Response.json({
        ok: true,
        node_id: targetNode.node_id,
        network_id: targetNode.network_id,
        owner_user_id: nextOwner,
        previous_owner_user_id: previousOwner,
      }));
    }
    const permReportMatch = url.pathname.match(/^\/api\/networks\/([^/]+)\/node-permission-report$/);
    if (permReportMatch && req.method === "GET") {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (restAuth.networkId) return userTokenRequired(req);
      const networkId = decodeURIComponent(permReportMatch[1]);
      const role = restCallerNetworkRole(restAuth, networkId);
      if (!isAdmin && role !== "owner" && role !== "admin") {
        return withCors(req, Response.json({ ok: false, error: "permission_denied", message: "network owner/admin only" }, { status: 403 }));
      }
      const sinceRaw = url.searchParams.get("since");
      const sinceMs = sinceRaw ? Date.parse(sinceRaw) : Date.now() - 7 * 86_400_000;
      if (!Number.isFinite(sinceMs)) return withCors(req, Response.json({ ok: false, error: "invalid_since" }, { status: 400 }));
      const sinceHour = new Date(sinceMs).toISOString().slice(0, 13);
      const rows = db.all<{ node_id: string; route: string; reason: string; hits: number | string; sample: string | null; last_hour: string }>(
        `SELECT node_id, route, reason, SUM(hits) AS hits, MAX(sample) AS sample, MAX(hour) AS last_hour
           FROM node_permission_log WHERE network_id = ?1 AND hour >= ?2
          GROUP BY node_id, route, reason ORDER BY node_id, route, reason`,
        networkId, sinceHour);
      const byNode = new Map<string, { node_id: string; alias: string | null; permission_mode: string; total: number; by_reason: Record<string, number>; routes: Array<{ route: string; reason: string; hits: number; sample: string | null; last_hour: string }>; tool_calls?: Array<{ tool: string; hits: number }>; tool_calls_total?: number; unbound_token?: boolean; unbound_token_name?: string | null; enforce_impact: Record<string, number> }>();
      for (const r of rows) {
        let entry = byNode.get(r.node_id);
        if (!entry) {
          const n = db.get<{ alias: string | null; permission_mode: string | null }>("SELECT alias, permission_mode FROM nodes WHERE node_id = ?1", r.node_id);
          entry = { node_id: r.node_id, alias: n?.alias ?? null, permission_mode: n?.permission_mode || "normal", total: 0, by_reason: {}, routes: [], enforce_impact: {} };
          byNode.set(r.node_id, entry);
        }
        const hits = Number(r.hits);
        entry.total += hits;
        entry.by_reason[r.reason] = (entry.by_reason[r.reason] ?? 0) + hits;
        // #2970 判据④ 演练发现：这些行数**不等于**「打开 enforce 行为会变」的次数。
        // 按 enforceImpactOf 分三类，让管理员看得出哪些是真增量、哪些本来就被拦着。
        const impact = enforceImpactOf(r.reason as any);
        entry.enforce_impact[impact] = (entry.enforce_impact[impact] ?? 0) + hits;
        entry.routes.push({ route: r.route, reason: r.reason, hits, sample: r.sample, last_hour: r.last_hour });
      }
      // #2969 —— 按节点的工具调用明细。
      // 为什么要这个：管理员在设「只能用哪些工具」之前，需要先看**这台节点实际用过哪些**，
      // 否则白名单只能凭想象写，第一次上线就是拦掉在用的工具。
      // 之前账本只有网络级合计（by_tool），且 nodes 只从「被拒过的行」聚合 ——
      // 一台从不越界但天天在用的节点，在报表里根本不存在。
      //
      // #2971 之后账本包含读类工具，这里的明细才第一次是「全部调用面」而不是「会被拦的那部分」。
      const perNodeCalls = db.all<{ node_id: string; tool: string; hits: number | string }>(
        `SELECT node_id, tool, SUM(hits) AS hits FROM node_tool_calls
          WHERE network_id = ?1 AND hour >= ?2
          GROUP BY node_id, tool ORDER BY node_id, SUM(hits) DESC`,
        networkId, sinceHour,
      );
      const callsByNode = new Map<string, Array<{ tool: string; hits: number }>>();
      for (const r of perNodeCalls) {
        const list = callsByNode.get(r.node_id) ?? [];
        list.push({ tool: r.tool, hits: Number(r.hits) });
        callsByNode.set(r.node_id, list);
      }
      // 有调用但没被拒过的节点也要出现在结果里（total = 0）。
      for (const nodeId of callsByNode.keys()) {
        if (byNode.has(nodeId)) continue;
        const n = db.get<{ alias: string | null; permission_mode: string | null }>("SELECT alias, permission_mode FROM nodes WHERE node_id = ?1", nodeId);
        byNode.set(nodeId, { node_id: nodeId, alias: n?.alias ?? null, permission_mode: n?.permission_mode || "normal", total: 0, by_reason: {}, routes: [], enforce_impact: {} });
      }
      for (const entry of byNode.values()) {
        const list = callsByNode.get(entry.node_id) ?? [];
        entry.tool_calls = list;
        entry.tool_calls_total = list.reduce((n, e) => n + e.hits, 0);
        // 未绑定节点的令牌：账本用 `token:<token_id>` 当键（nodeIdentity 的老路径）。
        // 它们**没有 nodes 行**，所以两张白名单都管不到它们（toolAllowlist 为 null ⇒ 不限制）。
        // 报表里必须显式标出来，否则管理员会以为「名单之外没有别人在派活」。
        // 这里只标注，不改变任何判定。
        if (entry.node_id.startsWith("token:")) {
          entry.unbound_token = true;
          // 令牌名往往就是答案：账本里是 `token:tok_xxx`，光看这个没法处理。
          // 线上实测这 4 个令牌的名字是 `node:ANet基建` / `node:TMWork` …，而 nodes 表里
          // 已经没有这些 alias 了 —— 节点改过名、令牌没跟着改，于是解析成「未注册」，
          // 白名单静默不生效。把名字带出来，管理员才知道该改哪个令牌。
          const tok = db.get<{ name: string | null }>("SELECT name FROM api_tokens WHERE token_id = ?1", entry.node_id.slice(6));
          entry.unbound_token_name = tok?.name ?? null;
        }
      }
      const nodes = [...byNode.values()].sort((a, b) =>
        b.tool_calls_total - a.tool_calls_total || b.total - a.total || a.node_id.localeCompare(b.node_id));
      // #2823 —— 调用面分母。`total` 只数「本来会被拒」的次数；没有分母时
      // 「0 命中」既可能是没人越界，也可能是没人碰过这些工具，两者结论相反。
      // 这里单独给一份 classified 工具的真实调用数（按小时合并后的 hits 之和），
      // 与拒绝统计**分表分字段**，不改上面 `total` 的口径。
      const callRows = db.all<{ tool: string; hits: number | string }>(
        `SELECT tool, SUM(hits) AS hits FROM node_tool_calls
          WHERE network_id = ?1 AND hour >= ?2 GROUP BY tool ORDER BY SUM(hits) DESC`,
        networkId, sinceHour,
      );
      const toolCalls = callRows.map((r) => ({ tool: r.tool, hits: Number(r.hits) }));
      const deniedTotal = nodes.reduce((n, e) => n + e.total, 0);
      // 顶层汇总：切 enforce 的真实影响面是多少（explicit / likely_already_blocked 都不算）
      const enforceImpact: Record<string, number> = {};
      for (const e of nodes) {
        for (const [k, v] of Object.entries(e.enforce_impact)) enforceImpact[k] = (enforceImpact[k] ?? 0) + v;
      }
      const callsTotal = toolCalls.reduce((n, e) => n + e.hits, 0);
      return withCors(req, Response.json({
        ok: true, network_id: networkId, since: new Date(sinceMs).toISOString(), mode: nodePermissionsFlag(),
        total: deniedTotal,
        // changes_behavior 才是「打开 enforce 会改变行为」的次数；另外两类都不是增量。
        enforce_impact: enforceImpact,
        nodes,
        tool_calls: { total: callsTotal, by_tool: toolCalls },
      }));
    }

    // ── #2719 —— 凭据台账：哪把钥匙、绑没绑、最后一次用是什么时候、用它调过什么 ──
    //
    // 为什么不能只用 node-permission-report：那张报表是**按流量**聚合的，
    // 只列出「近 N 天有调用」的身份。生产实测 760 个未吊销令牌里有 381 个是
    // `node:` 开头但没绑定节点的，而其中只有 4 个在近 24h 出现过。
    // 剩下 377 个**在任何报表里都不存在** —— 于是「这把钥匙还有人在用吗」
    // 这个问题永远答不清，也就永远不敢吊销。
    //
    // 这里只读、只列元信息（不返回 token 值，Hub 本来也只存 hash），
    // 且要求「人的令牌 + 网络 owner/admin」—— 节点不能枚举网络的钥匙。
    const ledgerMatch = url.pathname.match(/^\/api\/networks\/([^/]+)\/token-ledger$/);
    if (ledgerMatch && req.method === "GET") {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (restAuth.networkId) return userTokenRequired(req);
      const networkId = decodeURIComponent(ledgerMatch[1]);
      const role = restCallerNetworkRole(restAuth, networkId);
      if (!isAdmin && role !== "owner" && role !== "admin") {
        return withCors(req, Response.json({ ok: false, error: "permission_denied", message: "network owner/admin only" }, { status: 403 }));
      }
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 200) || 200, 1), 1000);
      const rows = db.all<{ token_id: string; name: string | null; bound_node_id: string | null; scope: string | null; created_at: string | null; last_used_at: string | null }>(
        `SELECT token_id, name, bound_node_id, scope, created_at, last_used_at
           FROM api_tokens
          WHERE network_id = ?1 AND revoked_at IS NULL
          ORDER BY name, created_at DESC LIMIT ?2`,
        networkId, limit,
      );
      // 近 24h 的调用面（按账本键 `token:<id>`）。没有这一列，台账只是一份名单；
      // 有了它才能回答「这条要不要吊销」。
      const sinceHour = new Date(Date.now() - 86_400_000).toISOString().slice(0, 13);
      const calls = db.all<{ node_id: string; tool: string; hits: number | string }>(
        `SELECT node_id, tool, SUM(hits) AS hits FROM node_tool_calls
          WHERE network_id = ?1 AND hour >= ?2 AND node_id LIKE 'token:%'
          GROUP BY node_id, tool ORDER BY SUM(hits) DESC`,
        networkId, sinceHour,
      );
      const byToken = new Map<string, Array<{ tool: string; hits: number }>>();
      for (const c of calls) {
        const id = c.node_id.slice(6);
        const list = byToken.get(id) ?? [];
        list.push({ tool: c.tool, hits: Number(c.hits) });
        byToken.set(id, list);
      }
      const tokens = rows.map((r) => {
        const tools = byToken.get(r.token_id) ?? [];
        const writes = tools.filter((t) => t.tool.startsWith("mcp:send_") || t.tool.startsWith("mcp:requirements_")
          || t.tool.startsWith("mcp:projects_") || ["POST", "PUT", "PATCH", "DELETE"].includes(t.tool.split(" ")[0]))
          .reduce((n, t) => n + t.hits, 0);
        return {
          token_id: r.token_id,
          name: r.name,
          scope: r.scope,
          bound_node_id: r.bound_node_id,
          // 名字说自己是节点、却没有绑定 ⇒ 三张白名单都管不到它（nodeIdentity 会退化成 token: 键）
          looks_like_node: !!r.name && r.name.startsWith("node:"),
          unbound_node: !!r.name && r.name.startsWith("node:") && !r.bound_node_id,
          created_at: r.created_at,
          last_used_at: r.last_used_at,
          calls_24h: tools.reduce((n, t) => n + t.hits, 0),
          writes_24h: writes,
          top_tools: tools.slice(0, 3),
        };
      });
      // 🔴 summary 必须按**全量**算，不能按这一页算。
      // 2026-10-30 上线后第一次真实调用就抓到了：`?limit=5` 时 summary.total 报 5，
      // 而那个网络实际有 580 个令牌 —— 管理员会以为「只有 5 把钥匙」。
      // 分页只应影响 tokens 数组，不应影响计数。
      const agg = db.get<{ total: number | string; bound: number | string; unbound_node: number | string; unbound_node_in_use: number | string; unused_24h: number | string }>(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN bound_node_id IS NOT NULL THEN 1 ELSE 0 END) AS bound,
           SUM(CASE WHEN name LIKE 'node:%' AND bound_node_id IS NULL THEN 1 ELSE 0 END) AS unbound_node,
           SUM(CASE WHEN name LIKE 'node:%' AND bound_node_id IS NULL
                     AND EXISTS (SELECT 1 FROM node_tool_calls k
                                  WHERE k.node_id = 'token:' || t.token_id AND k.hour >= ?2)
                    THEN 1 ELSE 0 END) AS unbound_node_in_use,
           SUM(CASE WHEN NOT EXISTS (SELECT 1 FROM node_tool_calls k
                                      WHERE k.node_id = 'token:' || t.token_id AND k.hour >= ?2)
                    THEN 1 ELSE 0 END) AS unused_24h
         FROM api_tokens t
        WHERE t.network_id = ?1 AND t.revoked_at IS NULL`,
        networkId, sinceHour,
      );
      const num = (v: number | string | null | undefined) => Number(v ?? 0);
      return withCors(req, Response.json({
        ok: true,
        network_id: networkId,
        since: new Date(Date.now() - 86_400_000).toISOString(),
        limit,
        // summary 是全量；tokens 只是这一页（returned 一眼能看出被截断没有）
        summary: {
          total: num(agg?.total),
          bound: num(agg?.bound),
          unbound_node: num(agg?.unbound_node),
          // 「名义上还在、实际上没人用」的数量：这才是能不能吊销的判据
          unused_24h: num(agg?.unused_24h),
          unbound_node_in_use: num(agg?.unbound_node_in_use),
        },
        returned: tokens.length,
        tokens,
      }));
    }
    // #5976 Phase 1 (Log-Only) — 网管只读迁移盘点接口：列出仍隐式继承创建人 owner/admin 角色的
    // 存量 role='child' 节点令牌及其触达的 surface/action、hit_count 与建议迁移的 node_grants 能力。
    // 严格鉴权：仅该网络 owner/admin 的人类令牌（utok_）或 Hub 管理员可读；ntok_ 与普通 member 一律 403。
    const childAuditMatch = url.pathname.match(/^\/api\/networks\/([^/]+)\/child-token-audit$/);
    if (childAuditMatch && req.method === "GET") {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (restAuth.networkId) return userTokenRequired(req);
      const networkId = decodeURIComponent(childAuditMatch[1]);
      const role = restCallerNetworkRole(restAuth, networkId);
      if (!isAdmin && role !== "owner" && role !== "admin") {
        return withCors(req, Response.json({ ok: false, error: "permission_denied", message: "network owner/admin only" }, { status: 403 }));
      }
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 200) || 200, 1), 500);
      const filterNodeId = url.searchParams.get("node_id")?.trim() || null;
      const report = listChildTokenInheritedUsage({ networkId, nodeId: filterNodeId, limit });
      return withCors(req, Response.json({ ok: true, ...report }));
    }

    if (url.pathname === voiceModelsPath) {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (!restAuth.userId || restAuth.networkId || restAuth.isNodeChild || !requestToken(req)?.startsWith("utok_") ||
          !isHumanToken(restAuth.tokenId)) return userTokenRequired(req);
      const networkId = singleNetworkId(restScope);
      if (!networkId) return withCors(req, Response.json({ ok: false, error: "network_id_required" }, { status: 400 }));
      return withCors(req, await handleVoiceModels(req, { networkId, userId: restAuth.userId }));
    }

    if (url.pathname === voiceRealtimePath) {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (!restAuth.userId || !restAuth.tokenId || restAuth.networkId || restAuth.isNodeChild || !requestToken(req)?.startsWith("utok_") ||
          !isHumanToken(restAuth.tokenId)) return userTokenRequired(req);
      return withCors(req, await handleVoiceRealtime(req, {
        userId: restAuth.userId, username: restAuth.username, tokenId: restAuth.tokenId,
        isAdmin, defaultNetworkId: singleNetworkId(restScope),
      }, {
        bindVoiceControl: voiceControl.bind,
        ...(opts?.voiceRealtimeStreamPost ? { streamPost: opts.voiceRealtimeStreamPost } : {}),
      }));
    }

    // The optional decision plugin has its own lifecycle and no send/dispatch hooks.
    if (url.pathname === decisionPluginPath) {
      if (!restAuth?.userId || restAuth.networkId || restAuth.isNodeChild || !requestToken(req)?.startsWith("utok_")) return userTokenRequired(req);
      const networkId = singleNetworkId(restScope);
      if (!networkId) return withCors(req, Response.json({ ok: false, error: "network_id_required" }, { status: 400 }));
      return withCors(req, await handleDecisions(req, { networkId, userId: restAuth.userId, tokenId: restAuth.tokenId }));
    }

    // ── #1473 (#909): read-only Hub catalogs for the desktop client ──
    //
    // Skills / network secrets / Providers have existed on this Hub only as
    // MCP tools (list_skills, list_network_secrets, list_providers). With no
    // HTTP surface, the client shipped a fixture page instead
    // (agent-network-app/src/hub-scope-demo.ts: "Hub 这些写接口还没接通 ... 不发请求").
    // These three endpoints expose the SAME rows to a USER token and never a
    // secret value: names and timestamps only, plus the review flag, so the
    // client can stop inventing data.
    const hubCatalog = url.pathname === "/api/skills" ? "skills"
      : url.pathname === "/api/secrets" ? "secrets"
      : url.pathname === "/api/providers" ? "providers" : null;
    if (hubCatalog && req.method === "GET") {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      // A node token is not a person: it may not enumerate the network's
      // catalogs (same rule as the node-permission report above).
      if (restAuth.networkId) return userTokenRequired(req);
      const networkId = singleNetworkId(restScope);
      if (!networkId) return withCors(req, Response.json({ ok: false, error: "network_id_required" }, { status: 400 }));
      const role = restCallerNetworkRole(restAuth, networkId);
      if (!isAdmin && !role) {
        return withCors(req, Response.json({ ok: false, error: "permission_denied", message: "network member only" }, { status: 403 }));
      }
      const reviewer = isAdmin || role === "owner" || role === "admin";
      if (hubCatalog === "skills") {
        // Pending submissions stay invisible to plain members even when they
        // ask: `include_pending` is a reviewer switch, not a client wish.
        const incRaw = url.searchParams.get("include_pending");
        const includePending = (incRaw === "1" || incRaw === "true") && reviewer;
        const statusFilter = url.searchParams.get("status");
        const query = url.searchParams.get("query");
        const rawLimit = Number(url.searchParams.get("limit") ?? 100);
        return withCors(req, Response.json(listSkillsHttp({
          networkId,
          reviewer,
          includePending,
          statusFilter,
          query,
          limit: rawLimit,
        })));
      }
      if (hubCatalog === "secrets") {
        // Default response (and ALL responses for plain members / viewers) stays strictly
        // { key, updated_at } (pinned by hub-catalog-read-http).
        // P1-④: Extended metadata (description, description_updated_at, version, 6-char fingerprint,
        // delivery_mode, active/synced grant counts) is strictly owner/admin-only (human tokens).
        // The ciphertext columns are NEVER selected in either mode.
        const includeGrants = url.searchParams.get("include_grants") === "1"
          && reviewer
          && isHumanToken(restAuth.tokenId);
        if (!includeGrants) {
          const rows = db.all<{ key: string; updated_at: number | string | null }>(
            "SELECT key, updated_at FROM network_secrets WHERE network_id = ?1 ORDER BY key", networkId);
          return withCors(req, Response.json({
            ok: true, network_id: networkId,
            keys: rows.map(r => ({ key: r.key, updated_at: r.updated_at ?? null })),
          }));
        }
        const rows = db.all<{ key: string; version: number | null; fingerprint: string | null; delivery_mode: string | null; description: string | null; description_updated_at: number | string | null; group_name: string | null; updated_at: number | string | null }>(
          "SELECT key, version, fingerprint, delivery_mode, description, description_updated_at, group_name, updated_at FROM network_secrets WHERE network_id = ?1 ORDER BY key", networkId);
        const counts = grantCountsByVaultKey(networkId);
        return withCors(req, Response.json({
          ok: true, network_id: networkId,
          keys: rows.map(r => {
            const c = counts.get(r.key);
            return {
              key: r.key,
              updated_at: r.updated_at ?? null,
              version: Number(r.version ?? 1),
              fingerprint: r.fingerprint ?? null,
              delivery_mode: r.delivery_mode === "memory_only" ? "memory_only" : "disk_0600",
              description: typeof r.description === "string" && r.description.trim() ? r.description : null,
              description_updated_at: r.description_updated_at ?? null,
              group_name: typeof r.group_name === "string" && r.group_name.trim() ? r.group_name : null,
              active_grants_count: c?.active ?? 0,
              synced_grants_count: c?.synced ?? 0,
            };
          }),
        }));
      }
      const providers = readHubProviders({ userId: restAuth.userId ?? null, isNode: false, networkId });
      if (!providers.ok) {
        return withCors(req, Response.json(providers, { status: 403 }));
      }
      return withCors(req, Response.json({ ...providers, network_id: networkId }));
    }

    // ── #5990: SkillHub HTTP full CRUD/review, per-node install/uninstall, and Team Skills sync ──
    if (url.pathname === "/api/skills" && req.method === "POST") {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (restAuth.networkId) return userTokenRequired(req);
      let body: any = null;
      try { body = await req.json(); } catch { body = null; }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 }));
      }
      const queryNet = url.searchParams.get("network_id")?.trim() || null;
      const bodyNet = typeof body.network_id === "string" && body.network_id.trim() ? body.network_id.trim() : null;
      if (queryNet && bodyNet && queryNet !== bodyNet) {
        return withCors(req, Response.json({ ok: false, error: "network_id_mismatch" }, { status: 400 }));
      }
      const networkId = queryNet || bodyNet || singleNetworkId(restScope);
      if (!networkId) {
        return withCors(req, Response.json({ ok: false, error: "network_id_required" }, { status: 400 }));
      }
      const role = restCallerNetworkRole(restAuth, networkId);
      if (!isAdmin && !role) {
        return withCors(req, Response.json({ ok: false, error: "access_denied", message: "not a member of requested network" }, { status: 403 }));
      }
      if (!isAdmin && role === "viewer") {
        return withCors(req, Response.json({ ok: false, error: "permission_denied", message: "viewer role cannot submit skills" }, { status: 403 }));
      }
      const reviewer = isAdmin || role === "owner" || role === "admin";
      const result = createSkillHttp({
        networkId,
        userId: restAuth.userId!,
        username: restAuth.username ?? null,
        reviewer,
        body,
      });
      const { httpStatus, ...payload } = result;
      return withCors(req, Response.json(payload, { status: httpStatus }));
    }

    // #5990 红线 ⑤：SkillHub 全链路只读审计查询（仅 owner/admin 人类登录，须在 /api/skills/:skill_id 之前匹配）
    if (url.pathname === "/api/skills/audit") {
      if (req.method !== "GET") {
        return withCors(req, Response.json({ ok: false, error: "method_not_allowed" }, { status: 405 }));
      }
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (restAuth.networkId) return userTokenRequired(req);
      const networkId = singleNetworkId(restScope);
      if (!networkId) {
        return withCors(req, Response.json({ ok: false, error: "network_id_required" }, { status: 400 }));
      }
      const role = restCallerNetworkRole(restAuth, networkId);
      if (!isAdmin && role !== "owner" && role !== "admin") {
        return withCors(req, Response.json({ ok: false, error: "permission_denied", message: "network owner/admin required" }, { status: 403 }));
      }
      return withCors(req, Response.json(listSkillHubAudit({
        networkId,
        skillId: url.searchParams.get("skill_id"),
        nodeId: url.searchParams.get("node_id"),
        action: url.searchParams.get("action"),
        limit: Number(url.searchParams.get("limit") ?? 50),
      })));
    }

    const skillItemMatch = url.pathname.match(/^\/api\/skills\/([^/]+)(\/review)?$/);
    if (skillItemMatch) {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (restAuth.networkId) return userTokenRequired(req);
      let skillId: string;
      try { skillId = decodeURIComponent(skillItemMatch[1]); } catch { return withCors(req, Response.json({ ok: false, error: "skill_not_found" }, { status: 404 })); }
      const isReviewPath = !!skillItemMatch[2];

      let body: any = null;
      if (req.method === "POST" || req.method === "PATCH") {
        try { body = await req.json(); } catch { body = null; }
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 }));
        }
      }

      const queryNet = url.searchParams.get("network_id")?.trim() || null;
      const bodyNet = body && typeof body.network_id === "string" && body.network_id.trim() ? body.network_id.trim() : null;
      if (queryNet && bodyNet && queryNet !== bodyNet) {
        return withCors(req, Response.json({ ok: false, error: "network_id_mismatch" }, { status: 400 }));
      }
      let networkId = queryNet || bodyNet || singleNetworkId(restScope);
      if (networkId) {
        const explicitRole = restCallerNetworkRole(restAuth, networkId);
        if (!isAdmin && !explicitRole) {
          return withCors(req, Response.json({ ok: false, error: "access_denied", message: "not a member of requested network" }, { status: 403 }));
        }
      } else {
        const foundNet = findSkillNetwork(skillId);
        if (!foundNet) {
          return withCors(req, Response.json({ ok: false, error: "skill_not_found" }, { status: 404 }));
        }
        const foundRole = restCallerNetworkRole(restAuth, foundNet);
        if (!isAdmin && !foundRole) {
          return withCors(req, Response.json({ ok: false, error: "skill_not_found" }, { status: 404 }));
        }
        networkId = foundNet;
      }

      const role = restCallerNetworkRole(restAuth, networkId);
      const reviewer = isAdmin || role === "owner" || role === "admin";

      if (!isReviewPath && req.method === "GET") {
        const res = getSkillDetailHttp({ skillId, networkId, reviewer });
        if (!res.ok) return withCors(req, Response.json({ ok: false, error: res.error }, { status: res.status }));
        return withCors(req, Response.json(res));
      }
      if (isReviewPath && req.method === "POST") {
        const res = reviewSkillCore({
          networkId,
          skillId,
          decision: body.decision,
          note: body.review_note !== undefined ? body.review_note : body.note,
          userId: restAuth.userId ?? null,
          username: restAuth.username ?? null,
          reviewer,
        });
        if (!res.ok) {
          return withCors(req, Response.json(
            { ok: false, error: res.error, ...(res.status ? { status: res.status } : {}) },
            { status: res.httpStatus },
          ));
        }
        return withCors(req, Response.json({
          ok: true,
          network_id: networkId,
          skill_id: res.skill_id,
          status: res.status,
          review_note: res.skill.review_note,
          reviewed_at: res.skill.reviewed_at,
          skill: res.skill,
        }));
      }
      if (!isReviewPath && req.method === "PATCH") {
        const res = patchSkillHttp({
          networkId,
          skillId,
          userId: restAuth.userId!,
          username: restAuth.username ?? null,
          reviewer,
          body,
        });
        if (!res.ok) {
          const { httpStatus, ...errPayload } = res;
          return withCors(req, Response.json(errPayload, { status: httpStatus }));
        }
        return withCors(req, Response.json(res));
      }
      return withCors(req, Response.json({ ok: false, error: "method_not_allowed" }, { status: 405 }));
    }

    const nodeSkillActionMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)\/skills\/(install|uninstall)$/);
    const nodeSkillReqMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)\/skills\/requests\/([^/]+)$/);
    if (nodeSkillActionMatch || nodeSkillReqMatch) {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      let nodeRef: string;
      try { nodeRef = decodeURIComponent((nodeSkillActionMatch || nodeSkillReqMatch)![1]); } catch {
        return withCors(req, Response.json({ ok: false, error: "node_not_found" }, { status: 404 }));
      }
      const isNodeCaller = !!restAuth.networkId;
      const requestedNet = isNodeCaller
        ? restAuth.networkId
        : (url.searchParams.get("network_id")?.trim() || singleNetworkId(restScope));
      const target = resolveNodeSkillTarget(nodeRef, requestedNet);

      if (isNodeCaller) {
        // #5990 红线 ②：节点 token 严禁卸载、严禁给别的节点装/卸；仅允许非只读节点给自己发起「申请安装」并轮询该自装请求。
        if (nodeSkillActionMatch && nodeSkillActionMatch[2] === "uninstall") {
          return userTokenRequired(req);
        }
        const callerNode = nodeIdentity(restAuth.tokenId, restAuth.networkId);
        const isSelfTarget = !!target && !!callerNode && target.network_id === restAuth.networkId && (
          (callerNode.nodeId !== null && callerNode.nodeId === target.node_id)
          || (target.node_id.startsWith("session:") && callerNode.aliases.includes(target.alias))
        );
        if (!isSelfTarget) {
          return userTokenRequired(req);
        }
        if (nodeSkillActionMatch) {
          if (req.method !== "POST") {
            return withCors(req, Response.json({ ok: false, error: "method_not_allowed" }, { status: 405 }));
          }
          if (callerNode!.mode === "readonly") {
            return withCors(req, Response.json(
              { ok: false, error: "node_permission_mode_readonly", message: "readonly nodes cannot install skills" },
              { status: 403 },
            ));
          }
          let body: any = null;
          try { body = await req.json(); } catch { body = null; }
          if (!body || typeof body !== "object" || Array.isArray(body)) {
            return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 }));
          }
          const res = enqueueNodeSkillInstall({
            target: target!,
            userId: null,
            username: target!.alias,
            tokenId: restAuth.tokenId ?? null,
            actorType: "node",
            body,
          });
          if (!res.ok) {
            const { httpStatus, ...errPayload } = res;
            return withCors(req, Response.json(errPayload, { status: httpStatus }));
          }
          return withCors(req, Response.json(res));
        }
        if (nodeSkillReqMatch) {
          if (req.method !== "GET") {
            return withCors(req, Response.json({ ok: false, error: "method_not_allowed" }, { status: 405 }));
          }
          let requestId: string;
          try { requestId = decodeURIComponent(nodeSkillReqMatch[2]); } catch {
            return withCors(req, Response.json({ ok: false, error: "request_not_found" }, { status: 404 }));
          }
          const res = getNodeSkillRequestStatus({
            target: target!,
            requestId,
            requireOp: "skill_install",
            requireCreatedByToken: restAuth.tokenId || "unknown",
          });
          if (!res.ok) {
            return withCors(req, Response.json({ ok: false, error: res.error }, { status: res.httpStatus }));
          }
          return withCors(req, Response.json(res));
        }
      }

      if (!target) {
        return withCors(req, Response.json({ ok: false, error: "node_not_found" }, { status: 404 }));
      }
      const role = restCallerNetworkRole(restAuth, target.network_id);
      if (!isAdmin && !role) {
        return withCors(req, Response.json({ ok: false, error: "node_not_found" }, { status: 404 }));
      }
      // #5990 红线 ②：人类侧按节点装/卸与轮询仅认 network owner/admin（或 Hub admin）。
      if (!canManageNodeSkills({ isAdmin, networkRole: role })) {
        return withCors(req, Response.json(
          { ok: false, error: "permission_denied", message: "only network owners/admins can manage node skills" },
          { status: 403 },
        ));
      }

      if (nodeSkillActionMatch) {
        if (req.method !== "POST") {
          return withCors(req, Response.json({ ok: false, error: "method_not_allowed" }, { status: 405 }));
        }
        let body: any = null;
        try { body = await req.json(); } catch { body = null; }
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 }));
        }
        const action = nodeSkillActionMatch[2];
        const res = action === "install"
          ? enqueueNodeSkillInstall({
              target,
              userId: restAuth.userId!,
              username: restAuth.username ?? null,
              tokenId: restAuth.tokenId ?? null,
              actorType: "user",
              body,
            })
          : enqueueNodeSkillUninstall({
              target,
              userId: restAuth.userId!,
              username: restAuth.username ?? null,
              tokenId: restAuth.tokenId ?? null,
              body,
            });
        if (!res.ok) {
          const { httpStatus, ...errPayload } = res;
          return withCors(req, Response.json(errPayload, { status: httpStatus }));
        }
        return withCors(req, Response.json(res));
      }

      if (nodeSkillReqMatch) {
        if (req.method !== "GET") {
          return withCors(req, Response.json({ ok: false, error: "method_not_allowed" }, { status: 405 }));
        }
        let requestId: string;
        try { requestId = decodeURIComponent(nodeSkillReqMatch[2]); } catch {
          return withCors(req, Response.json({ ok: false, error: "request_not_found" }, { status: 404 }));
        }
        const res = getNodeSkillRequestStatus({ target, requestId });
        if (!res.ok) {
          return withCors(req, Response.json({ ok: false, error: res.error }, { status: res.httpStatus }));
        }
        return withCors(req, Response.json(res));
      }
    }

    if (url.pathname === "/api/network/team-skills") {
      if (req.method !== "GET") {
        return withCors(req, Response.json({ ok: false, error: "method_not_allowed" }, { status: 405 }));
      }
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (!restAuth.networkId) {
        return withCors(req, Response.json(
          { ok: false, error: "node_token_required", message: "GET /api/network/team-skills requires a network-bound node token" },
          { status: 403 },
        ));
      }
      const reqNet = url.searchParams.get("network_id")?.trim();
      if (reqNet && reqNet !== restAuth.networkId) {
        return withCors(req, Response.json({ ok: false, error: "access_denied", message: "node token is bound to another network" }, { status: 403 }));
      }
      return withCors(req, Response.json(listTeamSkillsForNetwork(restAuth.networkId)));
    }
    // 2026-10-31 —— **写侧也必须有 HTTP 面**，否则「第一行」只能由会用 MCP 的人录入。
    //
    // 现状：读有 REST（/api/providers），写只有 MCP（provider 工具 action=hub_put）
    //   ⇒ 客户端能显示「还没有 provider」，却没有任何办法把它变成「有」；
    //     而这一步恰好是「可选模型」的唯一阻塞。
    // 这里不复制校验逻辑：直接调用**同一个** putHubProvider，
    //   权限（owner）与校验（revision、模型名、baseUrl）都保持不变。
    if (url.pathname === "/api/providers" && req.method === "PUT") {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (restAuth.networkId) return userTokenRequired(req);
      const networkId = singleNetworkId(restScope);
      if (!networkId) return withCors(req, Response.json({ ok: false, error: "network_id_required" }, { status: 400 }));
      const role = restCallerNetworkRole(restAuth, networkId);
      if (!isAdmin && role !== "owner" && role !== "admin") {
        return withCors(req, Response.json({ ok: false, error: "permission_denied", message: "network owner/admin only" }, { status: 403 }));
      }
      let body: any = null;
      try { body = await req.json(); } catch { return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 })); }
      const revision = Number.isSafeInteger(body?.revision) ? body.revision : NaN;
      if (!Number.isSafeInteger(revision)) {
        return withCors(req, Response.json({ ok: false, error: "invalid_revision", hint: "传 0 表示新建；后续传回读到的 revision" }, { status: 400 }));
      }
      const saved = putHubProvider({ userId: restAuth.userId ?? null, isNode: false, networkId }, revision, body?.provider);
      if (!saved.ok) {
        // 状态码来自穷尽表（hub-provider-config.ts: PROVIDER_WRITE_STATUS），不再在这里写三元式
        return withCors(req, Response.json(saved, { status: providerWriteStatus(saved.error) }));
      }
      return withCors(req, Response.json({ ...saved, network_id: networkId }));
    }

    // ── #6098: Global Hub Provider connectivity test, cross-runtime bindings & batch sync ──
    const hubGuideMatch = req.method === "POST"
      ? url.pathname.match(/^\/api\/providers\/([^/]+)\/guided-setup$/)
      : null;
    const hubProviderDaemonTestMatch = req.method === "POST"
      ? url.pathname.match(/^\/api\/providers\/([^/]+)\/daemon-test$/)
      : null;
    const hubProviderTestMatch = req.method === "POST"
      ? url.pathname.match(/^\/api\/providers\/([^/]+)\/test$/)
      : null;
    const hubProviderBindingsMatch = req.method === "GET"
      ? url.pathname.match(/^\/api\/providers\/([^/]+)\/bindings$/)
      : null;
    const hubProviderSyncMatch = req.method === "POST"
      ? url.pathname.match(/^\/api\/providers\/([^/]+)\/sync$/)
      : null;
    if (hubGuideMatch || hubProviderDaemonTestMatch || hubProviderTestMatch || hubProviderBindingsMatch || hubProviderSyncMatch) {
      const noStore = { "Cache-Control": "no-store" };
      if (!restAuth) {
        return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401, headers: noStore }));
      }
      const rawCred = requestToken(req, { allowQueryToken: false });
      if (rawCred.startsWith("ntok_") || !isHumanToken(restAuth.tokenId)) {
        return userTokenRequired(req);
      }
      const reqNetParam = url.searchParams.get("network_id")?.trim() || null;
      if (restAuth.networkId && reqNetParam && reqNetParam !== restAuth.networkId) {
        return withCors(req, Response.json(
          { ok: false, error: "access_denied", message: "token is bound to a different network" },
          { status: 403, headers: noStore },
        ));
      }
      const networkId = restAuth.networkId ?? singleNetworkId(restScope);
      if (!networkId) {
        return withCors(req, Response.json({ ok: false, error: "network_id_required" }, { status: 400, headers: noStore }));
      }
      const role = restCallerNetworkRole(restAuth, networkId);
      let providerId = "";
      try {
        const rawParam = (hubGuideMatch ?? hubProviderDaemonTestMatch ?? hubProviderTestMatch ?? hubProviderBindingsMatch ?? hubProviderSyncMatch)![1] ?? "";
        providerId = decodeURIComponent(rawParam).trim();
      } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_hub_provider" }, { status: 400, headers: noStore }));
      }
      const human = {
        userId: restAuth.userId ?? null,
        isNode: false,
        networkId,
        tokenId: restAuth.tokenId ?? null,
        rawCredential: rawCred,
        isGlobalAdmin: isAdmin,
      };

      if (hubProviderBindingsMatch) {
        if (!isAdmin && !role) {
          return withCors(req, Response.json({ ok: false, error: "provider_access_denied", message: "network member only" }, { status: 403, headers: noStore }));
        }
        const bindings = readHubProviderBindings(human, providerId);
        if (!bindings.ok) {
          return withCors(req, Response.json(bindings, { status: providerWriteStatus(bindings.error), headers: noStore }));
        }
        return withCors(req, Response.json(bindings, { headers: noStore }));
      }

      if (!isAdmin && role !== "owner" && role !== "admin") {
        return withCors(req, Response.json({ ok: false, error: "provider_access_denied", message: "network owner/admin only" }, { status: 403, headers: noStore }));
      }

      if (hubGuideMatch) {
        if (!rawCred || !reqNetParam || reqNetParam !== networkId) {
          return withCors(req, Response.json({ ok: false, error: "network_id_required" }, { status: 400, headers: noStore }));
        }
        return withCors(req, await generateGuide(human, providerId, req));
      }

      if (hubProviderDaemonTestMatch) {
        const respond = (value: unknown, status = 200) =>
          withCors(req, Response.json(value, { status, headers: noStore }));
        const payload = z.object({
          daemon_node_id: z.string().trim().min(1).max(200),
          revision: z.number().int().positive(),
          protocol: z.string().min(1).max(64),
        }).strict().safeParse(await req.json().catch(() => null));
        if (!payload.success) return respond({ ok: false, error: "invalid_daemon_test" }, 400);
        const { daemon_node_id, protocol, revision } = payload.data;
        const params: any[] = [daemon_node_id, networkId];
        const visible = addAgentNetworkScope(
          "SELECT node_id FROM nodes WHERE node_id=?1 AND network_id=?2", params, restScope,
          { alias: "alias", nodeId: "node_id" },
        );
        if (!db.get(visible, ...params)) return respond({ ok: false, error: "daemon_not_found" }, 404);
        const result = await testProviderFromDaemon(human, providerId, daemon_node_id, protocol, revision, req.signal);
        if (result.ok) return respond(result);
        const statuses: Record<string, number> = {
          ...PROVIDER_WRITE_STATUS,
          daemon_not_found: 404, daemon_offline: 409, daemon_probe_busy: 409,
          daemon_probe_unsupported: 422, daemon_probe_target_unsupported: 422,
          daemon_probe_no_reply: 504, daemon_probe_cancelled: 408,
        };
        return respond(result, statuses[result.error] ?? 500);
      }

      if (hubProviderTestMatch) {
        let testProtocol: unknown = url.searchParams.get("protocol")?.trim() || undefined;
        try {
          const rawText = await req.text();
          if (rawText.trim()) {
            const parsed = JSON.parse(rawText);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400, headers: noStore }));
            }
            if ("protocol" in parsed && parsed.protocol !== undefined) {
              testProtocol = parsed.protocol;
            }
          }
        } catch {
          return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400, headers: noStore }));
        }
        const probed = await testHubProvider(
          human,
          providerId,
          testProtocol !== undefined ? { protocol: testProtocol as any } : {},
        );
        if ("error" in probed) {
          return withCors(req, Response.json(probed, { status: providerWriteStatus(probed.error), headers: noStore }));
        }
        return withCors(req, Response.json(probed, { headers: noStore }));
      }

      let syncBody: unknown = {};
      try {
        const rawText = await req.text();
        if (rawText.trim()) {
          const parsed = JSON.parse(rawText);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400, headers: noStore }));
          }
          syncBody = parsed;
        }
      } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400, headers: noStore }));
      }
      const synced = await syncHubProvider(human, providerId, syncBody, { signal: req.signal });
      if ("error" in synced) {
        return withCors(req, Response.json(synced, { status: providerWriteStatus(synced.error), headers: noStore }));
      }
      return withCors(req, Response.json(synced, { headers: noStore }));
    }

    // ── #6352 (parent #6351 PR 1): Hub subscription account registry & unified quota overview ──
    if (url.pathname === "/api/hub/subscription-accounts") {
      const noStore = { "Cache-Control": "no-store" };
      if (req.method !== "GET") {
        return withCors(req, Response.json({ ok: false, error: "method_not_allowed" }, { status: 405, headers: noStore }));
      }
      if (!restAuth) {
        return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401, headers: noStore }));
      }
      const rawCred = requestToken(req, { allowQueryToken: false });
      if (restAuth.networkId || rawCred.startsWith("ntok_") || !isHumanToken(restAuth.tokenId)) {
        const denied = userTokenRequired(req);
        denied.headers.set("Cache-Control", "no-store");
        return denied;
      }
      const networkId = resolveRestWriteNetworkId(restScope, restAuth, isAdmin);
      if (!networkId) {
        return withCors(req, Response.json({ ok: false, error: "network_id_required" }, { status: 400, headers: noStore }));
      }
      const role = restCallerNetworkRole(restAuth, networkId);
      if (!isAdmin && !role) {
        return withCors(req, Response.json(
          { ok: false, error: "permission_denied", message: "network member only" },
          { status: 403, headers: noStore },
        ));
      }
      const rawProvider = url.searchParams.get("provider");
      let providerFilter: SubscriptionProvider | null = null;
      if (rawProvider !== null && rawProvider.trim() !== "") {
        providerFilter = parseSubscriptionProvider(rawProvider);
        if (!providerFilter) {
          return withCors(req, Response.json({
            ok: false,
            error: "invalid_provider",
            message: `provider must be one of: ${SUBSCRIPTION_PROVIDERS.join(", ")}`,
          }, { status: 400, headers: noStore }));
        }
      }
      return withCors(req, Response.json(
        listHubSubscriptionAccounts({ networkId, provider: providerFilter }),
        { headers: noStore },
      ));
    }

    const hubSubAccountMatch = url.pathname.match(/^\/api\/hub\/subscription-accounts\/([^/]+)$/);
    if (hubSubAccountMatch) {
      const noStore = { "Cache-Control": "no-store" };
      if (req.method !== "DELETE") {
        return withCors(req, Response.json({ ok: false, error: "method_not_allowed" }, { status: 405, headers: noStore }));
      }
      if (!restAuth) {
        return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401, headers: noStore }));
      }
      const rawCred = requestToken(req, { allowQueryToken: false });
      if (restAuth.networkId || rawCred.startsWith("ntok_") || !isHumanToken(restAuth.tokenId)) {
        const denied = userTokenRequired(req);
        denied.headers.set("Cache-Control", "no-store");
        return denied;
      }
      let accountId = "";
      try {
        accountId = decodeURIComponent(hubSubAccountMatch[1] ?? "").trim();
      } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_account_id" }, { status: 400, headers: noStore }));
      }
      if (!accountId) {
        return withCors(req, Response.json({ ok: false, error: "invalid_account_id" }, { status: 400, headers: noStore }));
      }
      const explicitNetParam = url.searchParams.get("network_id")?.trim() || null;
      const resolvedNetId = resolveRestWriteNetworkId(restScope, restAuth, isAdmin);
      if (explicitNetParam) {
        const explicitRole = restCallerNetworkRole(restAuth, explicitNetParam);
        if (!isAdmin && explicitRole !== "owner" && explicitRole !== "admin") {
          return withCors(req, Response.json(
            { ok: false, error: "permission_denied", message: "network owner/admin only" },
            { status: 403, headers: noStore },
          ));
        }
      } else if (resolvedNetId) {
        const resolvedRole = restCallerNetworkRole(restAuth, resolvedNetId);
        if (!isAdmin && resolvedRole !== "owner" && resolvedRole !== "admin") {
          return withCors(req, Response.json(
            { ok: false, error: "permission_denied", message: "network owner/admin only" },
            { status: 403, headers: noStore },
          ));
        }
      }
      const meta = getSubscriptionAccountMeta(accountId);
      if (!meta) {
        return withCors(req, Response.json(
          { ok: false, error: "subscription_account_not_found" },
          { status: 404, headers: noStore },
        ));
      }
      const targetRole = restCallerNetworkRole(restAuth, meta.network_id);
      if (!isAdmin && !targetRole) {
        return withCors(req, Response.json(
          { ok: false, error: "access_denied", message: "access denied to target network" },
          { status: 403, headers: noStore },
        ));
      }
      if (!isAdmin && targetRole !== "owner" && targetRole !== "admin") {
        return withCors(req, Response.json(
          { ok: false, error: "permission_denied", message: "network owner/admin only" },
          { status: 403, headers: noStore },
        ));
      }
      if (explicitNetParam && meta.network_id !== explicitNetParam) {
        return withCors(req, Response.json(
          { ok: false, error: "subscription_account_not_found" },
          { status: 404, headers: noStore },
        ));
      }
      const deleted = deleteHubSubscriptionAccount({ networkId: meta.network_id, accountId: meta.id });
      if (!deleted.ok) {
        return withCors(req, Response.json(deleted, { status: 404, headers: noStore }));
      }
      return withCors(req, Response.json(deleted, { headers: noStore }));
    }

    // ── #6355 (parent #6289): Hub trusted read-only proxy for /api/studio/mes/:source ──
    const studioMesMatch = url.pathname.match(/^\/api\/studio\/mes(?:\/(.*))?$/);
    if (studioMesMatch) {
      const noStore = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
      if (req.method !== "GET") {
        return withCors(req, Response.json({ ok: false, error: "method_not_allowed" }, { status: 405, headers: noStore }));
      }
      if (!restAuth) {
        return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401, headers: noStore }));
      }
      const rawCred = requestToken(req, { allowQueryToken: false });
      if (restAuth.networkId || rawCred.startsWith("ntok_") || !isHumanToken(restAuth.tokenId)) {
        const denied = userTokenRequired(req);
        denied.headers.set("Cache-Control", "no-store");
        denied.headers.set("X-Content-Type-Options", "nosniff");
        return denied;
      }
      let rawSource = "";
      try {
        rawSource = decodeURIComponent(studioMesMatch[1] ?? "");
      } catch {
        return withCors(req, Response.json({ ok: false, error: "mes_source_not_found" }, { status: 404, headers: noStore }));
      }
      const networkId = resolveRestWriteNetworkId(restScope, restAuth, isAdmin);
      if (networkId) {
        const role = restCallerNetworkRole(restAuth, networkId);
        if (!isAdmin && !role) {
          return withCors(req, Response.json(
            { ok: false, error: "permission_denied", message: "network member only" },
            { status: 403, headers: noStore },
          ));
        }
      }
      const proxied = await handleStudioMesProxyRequest({
        req,
        url,
        rawSource,
        networkId,
      });
      return withCors(req, proxied);
    }

    // ── #6417 (parent #6412): Hub read-only Studio dispatch permission check ──
    if (url.pathname === "/api/studio/permission-check") {
      const noStore = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
      if (req.method !== "GET") {
        return withCors(req, Response.json({ ok: false, error: "method_not_allowed" }, { status: 405, headers: noStore }));
      }
      if (!restAuth) {
        return withCors(req, Response.json({ ok: false, error: "auth_required" }, { status: 401, headers: noStore }));
      }
      const rawCred = requestToken(req, { allowQueryToken: false });
      if (restAuth.networkId || rawCred.startsWith("ntok_") || !isHumanToken(restAuth.tokenId)) {
        const denied = userTokenRequired(req);
        denied.headers.set("Cache-Control", "no-store");
        denied.headers.set("X-Content-Type-Options", "nosniff");
        return denied;
      }
      const scopeIds = restScope.networkIds ?? (restScope.networkId ? null : getUserNetworkIds(restAuth.userId));
      const netId = restScope.networkId ?? (scopeIds && scopeIds.length === 1 ? scopeIds[0] : null);
      if (!netId) {
        return withCors(req, Response.json({ ok: false, error: "network_required" }, { status: 400, headers: noStore }));
      }
      const fromNodeId = (url.searchParams.get("from") ?? "").trim();
      const toNodeId = (url.searchParams.get("to") ?? "").trim();
      const validId = /^[^\s\x00-\x1f]{1,200}$/;
      if (!validId.test(fromNodeId) || !validId.test(toNodeId)) {
        return withCors(req, Response.json({ ok: false, error: "invalid_params" }, { status: 400, headers: noStore }));
      }
      const verdict = evaluateStudioPermissionCheck({
        networkId: netId,
        userId: restAuth.userId,
        fromNodeId,
        toNodeId,
      });
      if (!verdict.ok) {
        return withCors(req, Response.json({ ok: false, error: verdict.error }, { status: verdict.status, headers: noStore }));
      }
      return withCors(req, Response.json(verdict, { headers: noStore }));
    }

    // ── #5653: Network-managed Voice ASR config & authenticated member key distribution ──
    //
    // Network owner/admin configures Doubao ASR credentials once on the Hub
    // (encrypted at rest via vault.ts in `network_voice_configs`, isolated from
    // node-facing `network_secrets`). Authenticated human members read non-secret
    // status via GET /api/voice/config and fetch credentials via GET /api/voice/credentials
    // (Cache-Control: no-store) so clients connect directly to Doubao (streaming + flash)
    // without forwarding audio through the Hub.
    if (url.pathname === "/api/voice/config" && (req.method === "GET" || req.method === "PUT" || req.method === "DELETE")) {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (restAuth.networkId) return userTokenRequired(req);
      let body: Record<string, unknown> | null = null;
      if (req.method === "PUT") {
        try {
          const parsed = await req.json();
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 }));
          }
          body = parsed as Record<string, unknown>;
        } catch {
          return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 }));
        }
      }
      const bodyNetId = typeof body?.network_id === "string" && body.network_id.trim() ? body.network_id.trim() : null;
      const voiceScope = bodyNetId ? resolveRestNetworkScope(bodyNetId, restAuth, isAdmin) : restScope;
      if (voiceScope.denied) {
        return withCors(req, Response.json({ ok: false, error: voiceScope.denied }, { status: 403 }));
      }
      const networkId = resolveRestWriteNetworkId(voiceScope, restAuth, isAdmin);
      if (!networkId) return withCors(req, Response.json({ ok: false, error: "network_id_required" }, { status: 400 }));
      const role = restCallerNetworkRole(restAuth, networkId);
      const canManage = isAdmin || role === "owner" || role === "admin";
      const canUse = canManage || role === "member";
      const voiceState = () => {
        const speech = restAuth.userId && !restAuth.isNodeChild && isHumanToken(restAuth.tokenId)
          ? speechStatus({ networkId, userId: restAuth.userId }) : undefined;
        const realtime = canUse && restAuth.userId && !restAuth.isNodeChild && isHumanToken(restAuth.tokenId)
          ? getVoiceRealtimeConfig(networkId) : { voice_realtime_v1: false };
        const res = Response.json({ ...readNetworkVoiceConfig(networkId, canManage, canUse && !speech?.asr), speech,
          ...(speech && canUse ? { voice_tasks_v1: true } : {}), ...realtime });
        res.headers.set("Cache-Control", "no-store");
        return withCors(req, res);
      };
      if (req.method === "GET") {
        if (!isAdmin && !role) {
          return withCors(req, Response.json({ ok: false, error: "permission_denied", message: "network member only" }, { status: 403 }));
        }
        return voiceState();
      }
      if (!canManage) {
        return withCors(req, Response.json({ ok: false, error: "permission_denied", message: "network owner/admin only" }, { status: 403 }));
      }
      const actorUserId = restAuth.userId ?? null;
      const actorUsername = restAuth.username ?? null;
      if (req.method === "DELETE") {
        deleteNetworkVoiceConfig(networkId, actorUserId, actorUsername);
        return voiceState();
      }
      const saved = saveNetworkVoiceConfig(networkId, actorUserId, actorUsername, body!);
      if (!saved.ok) {
        return withCors(req, Response.json(saved, { status: voiceWriteStatus(saved.error) }));
      }
      return voiceState();
    }

    if (url.pathname === "/api/voice/credentials" && req.method === "GET") {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (restAuth.networkId) return userTokenRequired(req);
      const networkId = resolveRestWriteNetworkId(restScope, restAuth, isAdmin);
      if (!networkId) return withCors(req, Response.json({ ok: false, error: "network_id_required" }, { status: 400 }));
      const role = restCallerNetworkRole(restAuth, networkId);
      if (!isAdmin && !role) {
        return withCors(req, Response.json({ ok: false, error: "permission_denied", message: "network member only" }, { status: 403 }));
      }
      const canUse = isAdmin || role === "owner" || role === "admin" || role === "member";
      if (!canUse) {
        return withCors(req, Response.json({
          ok: false,
          error: "voice_viewer_forbidden",
          message: "只读成员（viewer）无对话权限，不发放网络共享语音 Key",
        }, { status: 403 }));
      }
      const issued = readNetworkVoiceCredentials(networkId, {
        userId: restAuth.userId ?? null,
        username: restAuth.username ?? null,
      });
      const { status, ...payload } = issued;
      const res = Response.json(payload, { status });
      res.headers.set("Cache-Control", "no-store");
      res.headers.set("Pragma", "no-cache");
      return withCors(req, res);
    }

    // ── External storage relay config (ModelScope / Aliyun OSS / AWS S3) ──
    //
    // Network owner/admin configures external object/LFS storage credentials once
    // on the Hub (encrypted at rest via vault.ts in `network_storage_configs`).
    // Clients upload & download file/image/video bytes directly to the configured
    // storage backend (0 file bytes routed through Hub bandwidth).
    if (url.pathname === "/api/storage/config" && (req.method === "GET" || req.method === "PUT" || req.method === "DELETE")) {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (req.method === "GET" && restAuth.networkId) {
        // Node tokens may read non-secret metadata (enabled, provider, max_file_bytes) for their bound network.
        const res = Response.json(readNetworkStorageConfig(restAuth.networkId, false));
        res.headers.set("Cache-Control", "no-store");
        return withCors(req, res);
      }
      if (restAuth.networkId) return userTokenRequired(req);
      let body: Record<string, unknown> | null = null;
      if (req.method === "PUT") {
        try {
          const parsed = await req.json();
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 }));
          }
          body = parsed as Record<string, unknown>;
        } catch {
          return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 }));
        }
      }
      const bodyNetId = typeof body?.network_id === "string" && body.network_id.trim() ? body.network_id.trim() : null;
      const storageScope = bodyNetId ? resolveRestNetworkScope(bodyNetId, restAuth, isAdmin) : restScope;
      if (storageScope.denied) {
        return withCors(req, Response.json({ ok: false, error: storageScope.denied }, { status: 403 }));
      }
      const networkId = resolveRestWriteNetworkId(storageScope, restAuth, isAdmin);
      if (!networkId) return withCors(req, Response.json({ ok: false, error: "network_id_required" }, { status: 400 }));
      const role = restCallerNetworkRole(restAuth, networkId);
      const canManage = isAdmin || role === "owner" || role === "admin";
      if (req.method === "GET") {
        if (!isAdmin && !role) {
          return withCors(req, Response.json({ ok: false, error: "permission_denied", message: "network member only" }, { status: 403 }));
        }
        const res = Response.json(readNetworkStorageConfig(networkId, canManage));
        res.headers.set("Cache-Control", "no-store");
        return withCors(req, res);
      }
      if (!canManage) {
        return withCors(req, Response.json({ ok: false, error: "permission_denied", message: "network owner/admin only" }, { status: 403 }));
      }
      const actorUserId = restAuth.userId ?? null;
      const actorUsername = restAuth.username ?? null;
      if (req.method === "DELETE") {
        const res = Response.json(deleteNetworkStorageConfig(networkId, actorUserId, actorUsername));
        res.headers.set("Cache-Control", "no-store");
        return withCors(req, res);
      }
      const urlCheck = await validateStorageConfigUrlsAsync(networkId, body!);
      if (!urlCheck.ok) {
        return withCors(req, Response.json(urlCheck, { status: storageWriteStatus(urlCheck.error) }));
      }
      const privacyCheck = await verifyStorageConfigPrivateAsync(networkId, body!);
      if (!privacyCheck.ok) {
        return withCors(req, Response.json({
          ok: false,
          error: privacyCheck.error,
          message: privacyCheck.message,
          ...(privacyCheck.visibility ? { visibility: privacyCheck.visibility } : {}),
        }, { status: privacyCheck.status }));
      }
      const saved = saveNetworkStorageConfig(networkId, actorUserId, actorUsername, body!);
      if (!saved.ok) {
        return withCors(req, Response.json(saved, { status: storageWriteStatus(saved.error) }));
      }
      const res = Response.json(saved);
      res.headers.set("Cache-Control", "no-store");
      return withCors(req, res);
    }

    if (url.pathname === "/api/storage/test" && req.method === "POST") {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (restAuth.networkId) return userTokenRequired(req);
      let body: Record<string, unknown> | null = null;
      try {
        const text = await req.text();
        if (text.trim()) {
          const parsed = JSON.parse(text);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 }));
          }
          body = parsed as Record<string, unknown>;
        }
      } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 }));
      }
      const bodyNetId = typeof body?.network_id === "string" && body.network_id.trim() ? body.network_id.trim() : null;
      const storageScope = bodyNetId ? resolveRestNetworkScope(bodyNetId, restAuth, isAdmin) : restScope;
      if (storageScope.denied) {
        return withCors(req, Response.json({ ok: false, error: storageScope.denied }, { status: 403 }));
      }
      const networkId = resolveRestWriteNetworkId(storageScope, restAuth, isAdmin);
      if (!networkId) return withCors(req, Response.json({ ok: false, error: "network_id_required" }, { status: 400 }));
      const role = restCallerNetworkRole(restAuth, networkId);
      const canManage = isAdmin || role === "owner" || role === "admin";
      if (!canManage) {
        return withCors(req, Response.json({ ok: false, error: "permission_denied", message: "network owner/admin only" }, { status: 403 }));
      }
      const draft: Record<string, unknown> | null = body ? (() => {
        const copy = { ...body };
        delete copy.network_id;
        return Object.keys(copy).length > 0 ? copy : null;
      })() : null;
      const result = await testNetworkStorageConfig(networkId, draft);
      const res = Response.json(result, { status: result.ok ? 200 : 400 });
      res.headers.set("Cache-Control", "no-store");
      return withCors(req, res);
    }

    // ── #1510: the log-only view of the secret transport gate ──
    //
    // Answers "how many secret writes WOULD a plain-HTTP refusal have blocked,
    // and on which node" before anyone turns the gate on. Same audience and
    // shape as the node-permission report: network owner/admin, aggregated.
    const envTransportLog = url.pathname.match(/^\/api\/networks\/([^/]+)\/env-transport-log$/);
    if (envTransportLog && req.method === "GET") {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (restAuth.networkId) return userTokenRequired(req);
      const networkId = decodeURIComponent(envTransportLog[1]);
      const role = restCallerNetworkRole(restAuth, networkId);
      if (!isAdmin && role !== "owner" && role !== "admin") {
        return withCors(req, Response.json({ ok: false, error: "permission_denied", message: "network owner/admin only" }, { status: 403 }));
      }
      const sinceRaw = url.searchParams.get("since");
      const sinceMs = sinceRaw ? Date.parse(sinceRaw) : Date.now() - 7 * 86_400_000;
      if (!Number.isFinite(sinceMs)) return withCors(req, Response.json({ ok: false, error: "invalid_since" }, { status: 400 }));
      const rows = readEnvTransportLog(networkId, new Date(sinceMs).toISOString().slice(0, 13));
      return withCors(req, Response.json({
        ok: true, network_id: networkId, since: new Date(sinceMs).toISOString(),
        total: rows.reduce((n, r) => n + r.hits, 0), rows,
      }));
    }

    // ── ANet Hub Phase 2/3: declarative persistent secret grants, delivery_mode policy, metadata description, vault delete & value-free audit logs ──
    const secretGrantBatch = url.pathname === "/api/secrets/grants/batch";
    const secretGrantDelete = !secretGrantBatch ? url.pathname.match(/^\/api\/secrets\/grants\/([^/]+)$/) : null;
    const secretPolicyPatch = url.pathname.match(/^\/api\/secrets\/([^/]+)\/policy$/);
    const secretMetaPatch = url.pathname.match(/^\/api\/secrets\/([^/]+)\/meta$/);
    const secretGroupPatch = url.pathname.match(/^\/api\/secrets\/([^/]+)\/group$/);
    const secretVaultDelete = (
      req.method === "DELETE"
      && !secretGrantBatch
      && !secretGrantDelete
      && url.pathname !== "/api/secrets/grants"
      && url.pathname !== "/api/secrets/audit"
    ) ? url.pathname.match(/^\/api\/secrets\/([^/]+)$/) : null;
    if (url.pathname === "/api/secrets/grants" || secretGrantBatch || secretGrantDelete || secretPolicyPatch || secretMetaPatch || secretGroupPatch || secretVaultDelete || url.pathname === "/api/secrets/audit") {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (restAuth.networkId) return userTokenRequired(req);
      const networkId = singleNetworkId(restScope);
      if (!networkId) return withCors(req, Response.json({ ok: false, error: "network_id_required" }, { status: 400 }));
      const human = { userId: restAuth.userId ?? null, isNode: false, networkId };

      if (secretGroupPatch && req.method === "PATCH") {
        let body: any;
        try { body = await req.json(); } catch { return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 })); }
        if (
          !body
          || typeof body !== "object"
          || Array.isArray(body)
          || !Object.prototype.hasOwnProperty.call(body, "group_name")
          || Object.keys(body).some(k => k !== "group_name")
        ) {
          return withCors(req, Response.json({
            ok: false,
            error: "invalid_group_name",
            message: "分组名格式不对，请只传入 group_name 字段",
          }, { status: 400 }));
        }
        let vaultKey: string;
        try { vaultKey = decodeURIComponent(secretGroupPatch[1]); } catch { return withCors(req, Response.json({ ok: false, error: "invalid_secret_key" }, { status: 400 })); }
        let res: ReturnType<typeof updateSecretGroup>;
        try {
          res = updateSecretGroup(human, vaultKey, { group_name: body.group_name });
        } catch {
          return withCors(req, Response.json({ ok: false, error: "secret_group_update_failed" }, { status: 500 }));
        }
        if (!res.ok) {
          const status = res.error === "secret_owner_only" || res.error === "secret_admin_required" ? 403
            : res.error === "vault_key_missing" ? 404
            : res.error === "vault_master_key_missing" || res.error === "vault_master_key_invalid" || res.error === "vault_decrypt_failed" || res.error === "secret_leak_check_unavailable" ? 503
            : 400;
          return withCors(req, Response.json(res, { status }));
        }
        return withCors(req, Response.json(res));
      }

      if (secretMetaPatch && req.method === "PATCH") {
        let body: any;
        try { body = await req.json(); } catch { return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 })); }
        let vaultKey: string;
        try { vaultKey = decodeURIComponent(secretMetaPatch[1]); } catch { return withCors(req, Response.json({ ok: false, error: "invalid_secret_key" }, { status: 400 })); }
        let res: ReturnType<typeof updateSecretMeta>;
        try {
          res = updateSecretMeta(human, vaultKey, { description: body?.description });
        } catch {
          return withCors(req, Response.json({ ok: false, error: "secret_meta_update_failed" }, { status: 500 }));
        }
        if (!res.ok) {
          const status = res.error === "secret_owner_only" || res.error === "secret_admin_required" ? 403
            : res.error === "vault_key_missing" ? 404
            : res.error === "vault_master_key_missing" || res.error === "vault_master_key_invalid" || res.error === "vault_decrypt_failed" || res.error === "secret_leak_check_unavailable" ? 503
            : 400;
          return withCors(req, Response.json(res, { status }));
        }
        return withCors(req, Response.json(res));
      }

      if (secretVaultDelete && req.method === "DELETE") {
        let vaultKey: string;
        try { vaultKey = decodeURIComponent(secretVaultDelete[1]); } catch { return withCors(req, Response.json({ ok: false, error: "invalid_secret_key" }, { status: 400 })); }
        let res: ReturnType<typeof deleteNetworkSecretWithGrants>;
        try {
          res = deleteNetworkSecretWithGrants(human, vaultKey);
        } catch {
          return withCors(req, Response.json({ ok: false, error: "secret_delete_failed" }, { status: 500 }));
        }
        if (!res.ok) {
          const status = res.error === "secret_owner_only" || res.error === "secret_admin_required" ? 403
            : res.error === "vault_key_missing" ? 404
            : res.error === "vault_key_in_use_by_provider" ? 409
            : 400;
          return withCors(req, Response.json(res, { status }));
        }
        for (const alias of res.notify_aliases) {
          pushEvent(alias, { type: "secret_grants_sync", vault_key: vaultKey, action: "vault_delete" }, networkId);
        }
        return withCors(req, Response.json({
          ok: true,
          network_id: res.network_id,
          key: res.key,
          revoked_grants: res.revoked_grants,
          notified_count: res.notify_aliases.length,
        }));
      }

      if (secretPolicyPatch && req.method === "PATCH") {
        let body: any;
        try { body = await req.json(); } catch { return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 })); }
        const vaultKey = decodeURIComponent(secretPolicyPatch[1]);
        const res = updateSecretDeliveryMode(human, vaultKey, body?.delivery_mode);
        if (!res.ok) {
          const status = res.error === "secret_owner_only" || res.error === "secret_admin_required" ? 403 : res.error === "vault_key_missing" ? 404 : 400;
          return withCors(req, Response.json(res, { status }));
        }
        for (const alias of res.notify_aliases) {
          pushEvent(alias, { type: "secret_grants_sync", vault_key: vaultKey, version: res.version, delivery_mode: res.delivery_mode }, networkId);
        }
        return withCors(req, Response.json({
          ok: true,
          network_id: res.network_id,
          key: res.key,
          version: res.version,
          delivery_mode: res.delivery_mode,
          notified_count: res.notify_aliases.length,
        }));
      }

      if (secretGrantBatch && req.method === "POST") {
        let body: any;
        try { body = await req.json(); } catch { return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 })); }
        let res: Awaited<ReturnType<typeof createSecretGrantsBatch>>;
        try {
          res = await createSecretGrantsBatch(human, body, {
            onFlushNotify: (aliases) => {
              for (const alias of aliases) {
                pushEvent(alias, { type: "secret_grants_sync", action: "batch_grant" }, networkId);
              }
            },
          });
        } catch {
          return withCors(req, Response.json({ ok: false, error: "secret_batch_failed", network_id: networkId }, { status: 500 }));
        }
        if (!res.ok) {
          if (res.error === "secret_batch_failed" && "results" in res) {
            return withCors(req, Response.json({
              ok: false,
              error: "secret_batch_failed",
              network_id: res.network_id,
              summary: res.summary,
              results: res.results,
              notified_count: res.notify_aliases.length,
            }, { status: 500 }));
          }
          const status = res.error === "secret_admin_required" || res.error === "user_token_required" ? 403
            : res.error === "batch_in_progress" ? 409
            : res.error === "secret_grants_schema_degraded" ? 503
            : res.error === "secret_batch_failed" ? 500
            : 400;
          return withCors(req, Response.json(res, { status }));
        }
        return withCors(req, Response.json({
          ok: true,
          network_id: res.network_id,
          summary: res.summary,
          results: res.results,
          notified_count: res.notify_aliases.length,
        }));
      }
      if (url.pathname === "/api/secrets/grants" && req.method === "GET") {
        const res = listSecretGrants(human, {
          vault_key: url.searchParams.get("key") || undefined,
          target_id: url.searchParams.get("target_id") || undefined,
          include_inactive: url.searchParams.get("include_inactive") === "1",
          usage_scope: url.searchParams.get("usage_scope") || undefined,
        });
        return withCors(req, Response.json(res, { status: res.ok ? 200 : res.error === "secret_admin_required" ? 403 : 400 }));
      }
      if (url.pathname === "/api/secrets/grants" && req.method === "POST") {
        let body: any;
        try { body = await req.json(); } catch { return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 })); }
        const res = createSecretGrants(human, body);
        if (!res.ok) {
          const status = res.error === "secret_admin_required" || res.error === "secret_owner_only" ? 403
            : res.error === "vault_key_missing" || res.error === "target_node_not_found" ? 404
            : res.error === "secret_grants_schema_degraded" ? 503
            : res.error === "grant_write_failed" ? 500
            : 400;
          return withCors(req, Response.json(res, { status }));
        }
        for (const alias of res.notify_aliases) {
          pushEvent(alias, { type: "secret_grants_sync", vault_key: body?.vault_key }, networkId);
        }
        return withCors(req, Response.json({
          ok: true,
          network_id: res.network_id,
          grants: res.grants,
          notified_count: res.notify_aliases.length,
          legacy_targets: res.legacy_targets,
        }));
      }
      if (secretGrantDelete && req.method === "DELETE") {
        const grantId = decodeURIComponent(secretGrantDelete[1]);
        const res = revokeSecretGrant(human, grantId);
        if (!res.ok) {
          const status = res.error === "secret_admin_required" ? 403 : res.error === "grant_not_found" ? 404 : 400;
          return withCors(req, Response.json(res, { status }));
        }
        for (const alias of res.notify_aliases) {
          pushEvent(alias, { type: "secret_grants_sync", grant_id: grantId, action: "revoke" }, networkId);
        }
        return withCors(req, Response.json({
          ok: true,
          grant: res.grant,
          notified_count: res.notify_aliases.length,
        }));
      }
      if (url.pathname === "/api/secrets/audit" && req.method === "GET") {
        const rawLimit = Number(url.searchParams.get("limit") ?? 50);
        const res = listSecretAuditLogs(human, {
          vault_key: url.searchParams.get("key") || undefined,
          limit: Number.isFinite(rawLimit) ? rawLimit : 50,
        });
        return withCors(req, Response.json(res, { status: res.ok ? 200 : res.error === "secret_admin_required" ? 403 : 400 }));
      }
    }

    // ── #6188 PR 2: node-authenticated real-time X25519 deploy-broker lease & readiness verify-ack ──
    // Dedicated HTTP endpoints (zero MCP tools/list budget impact). Strictly bound to caller node token.
    if (
      (url.pathname === "/api/node/secret-broker/lease" || url.pathname === "/api/node/secret-broker/verify-ack")
      && req.method === "POST"
    ) {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (!restAuth.networkId || !restAuth.tokenId) {
        return withCors(req, Response.json({ ok: false, error: "node_token_required" }, { status: 403 }));
      }
      const resolvedNode = resolveNodeCaller(restAuth.tokenId);
      if (!resolvedNode.ok || resolvedNode.kind !== "node" || resolvedNode.networkId !== restAuth.networkId) {
        return withCors(req, Response.json({
          ok: false,
          error: resolvedNode.ok ? "node_not_registered" : resolvedNode.reason,
        }, { status: 403 }));
      }
      const nodeCaller = {
        ok: true as const,
        networkId: resolvedNode.networkId,
        nodeId: resolvedNode.nodeId,
        alias: resolvedNode.alias,
      };
      let body: any;
      try { body = await req.json(); } catch { return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 })); }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 }));
      }

      if (url.pathname === "/api/node/secret-broker/lease") {
        const res = leaseBrokerSecretsForNode(nodeCaller, {
          usage_scope: body.usage_scope,
          grant_pubkey: body.grant_pubkey,
          boot_id: body.boot_id,
          requested_node_id: body.node_id,
        });
        const notices = Array.isArray((res as any).expired_notices) ? (res as any).expired_notices : [];
        for (const n of notices) {
          pushEvent(n.alias, { type: "secret_grants_sync", grant_id: n.grantId, vault_key: n.vaultKey, action: "expire" }, n.networkId);
        }
        const { expired_notices: _dropped, ...wire } = res as any;
        if (!res.ok) {
          const status = res.error === "invalid_usage_scope" || res.error === "envelope_public_key_required" ? 400
            : res.error === "target_node_not_found" ? 404
            : res.error === "vault_master_key_missing" || res.error === "vault_master_key_invalid" || res.error === "vault_decrypt_failed" ? 503
            : 403;
          return withCors(req, Response.json(wire, { status }));
        }
        return withCors(req, Response.json(wire, { status: 200 }));
      }

      // POST /api/node/secret-broker/verify-ack
      if (body.node_id !== undefined && body.node_id !== null && String(body.node_id).trim() !== nodeCaller.nodeId) {
        return withCors(req, Response.json({ ok: false, error: "cross_node_ack_denied" }, { status: 403 }));
      }
      const res = verifyAckBrokerGrantsForNode(nodeCaller, {
        usage_scope: body.usage_scope,
        status: body.status,
        reason: body.reason,
        boot_id: body.boot_id,
        grants: body.grants,
      });
      const notices = Array.isArray((res as any).expired_notices) ? (res as any).expired_notices : [];
      for (const n of notices) {
        pushEvent(n.alias, { type: "secret_grants_sync", grant_id: n.grantId, vault_key: n.vaultKey, action: "expire" }, n.networkId);
      }
      const { expired_notices: _dropped, ...wire } = res as any;
      if (!res.ok) {
        const status = res.error === "broker_capability_unavailable" ? 403
          : res.error === "target_node_not_found" ? 404
          : 400;
        return withCors(req, Response.json(wire, { status }));
      }
      return withCors(req, Response.json(wire, { status: 200 }));
    }

    // ── #1491 E1: the node-secret write lane over REST ──
    //
    // The lane already exists end to end (tools.ts `node_secret_*` →
    // scoped-secrets.ts → node doorbell → agent-node reconcileNodeSecrets), but
    // it is MCP-only and request/ack shaped: a caller enqueues a request, the
    // node applies it at its next start and acks with a snapshot. The client has
    // no way to drive that, which is the only reason it still "cannot manage a
    // node's env".
    //
    // Two endpoints, deliberately thin: enqueue, then poll. Authorization stays
    // where it already is — `scoped-secrets.ts` (`authorizeNodeSecretAccess`)
    // enforces network owner/admin (with dept narrowing), target node owner, or
    // department `manage_nodes:edit` grants, refusing unauthorized members and
    // any node token.
    const nodeSecretReq = url.pathname.match(/^\/api\/nodes\/([^/]+)\/secrets$/);
    const nodeSecretGet = url.pathname.match(/^\/api\/nodes\/([^/]+)\/secrets\/([^/]+)$/);
    if ((nodeSecretReq || nodeSecretGet) && !restAuth) {
      return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
    }
    if (nodeSecretReq && req.method === "POST") {
      if (restAuth!.networkId) return userTokenRequired(req);
      const networkId = singleNetworkId(restScope);
      if (!networkId) return withCors(req, Response.json({ ok: false, error: "network_id_required" }, { status: 400 }));
      const nodeId = decodeURIComponent(nodeSecretReq[1]);
      if (!nodeId) return withCors(req, Response.json({ ok: false, error: "node_id_required" }, { status: 400 }));
      let body: any;
      try { body = await req.json(); } catch { return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 })); }
      const action = body?.action;
      if (action !== "list" && action !== "put" && action !== "delete" && action !== "reload") {
        return withCors(req, Response.json({ ok: false, error: "invalid_action", message: "action must be list | put | delete | reload" }, { status: 400 }));
      }
      // A `put` without a revision is a client bug, not a server decision: the
      // node rejects it anyway, and silently inventing 0 would overwrite a file
      // the operator edited in the meantime.
      if (action !== "list" && action !== "reload" && !Number.isSafeInteger(body?.revision)) {
        return withCors(req, Response.json({ ok: false, error: "revision_required", message: "put/delete need the revision from the last list" }, { status: 400 }));
      }
      const result = requestNodeSecrets(
        { userId: restAuth!.userId ?? null, isNode: false, networkId },
        nodeId,
        action,
        body?.key,
        body?.value,
        body?.revision,
        body?.from_vault === true,
        typeof body?.vault_key === "string" ? body.vault_key : undefined,
      );
      if (result.ok) {
        const target = db.get<{ alias: string }>("SELECT alias FROM nodes WHERE node_id = ?1 AND network_id = ?2", nodeId, networkId);
        if (target?.alias) pushEvent(target.alias, { type: "node_secrets", request_id: result.request_id }, networkId);
      }
      // #4827 —— 用户提交后清掉对应的「举手」；delete 同理。
      if (result.ok && (action === "put" || action === "delete") && typeof body?.key === "string") {
        clearSecretRequest(nodeId, body.key);
      }
      if (!result.ok) {
        const status = result.error === "secret_admin_required" ? 403
          : result.error === "vault_key_missing" ? 404
          : result.error === "vault_master_key_missing" || result.error === "vault_master_key_invalid" || result.error === "vault_decrypt_failed" ? 503
          : result.error === "node_secrets_upgrade_required" ? 409
          : result.error === "secret_store_busy" || result.error === "secret_queue_busy" ? 409
          : 400;
        return withCors(req, Response.json(result, { status }));
      }
      // #4827 —— App 读快照走的是 POST {action:"list"}，pending 挂这里才是它真正能看到的地方。
      if (action === "list") {
        const pending = pendingSecretRequests(decodeURIComponent(nodeSecretReq[1]));
        if (pending) return withCors(req, Response.json({ ...result, pending }));
      }
      return withCors(req, Response.json(result));
    }
    // #4827 / #7043 —— 列表端点：agent 举手的待填密钥（App 卡片的数据源）。无待填时字段缺省，不是空数组。
    // 按与 node_secret_* 同口径做鉴权：网络 owner/admin（含部门收窄）、目标节点主人、或覆盖该节点部门的 manage_nodes:edit 管理员。
    if (nodeSecretReq && req.method === "GET") {
      if (restAuth!.networkId) return userTokenRequired(req);
      const listNet = singleNetworkId(restScope);
      if (!listNet) return withCors(req, Response.json({ ok: false, error: "network_id_required" }, { status: 400 }));
      const listNodeId = decodeURIComponent(nodeSecretReq[1]);
      const refusal = authorizeNodeSecretAccess(
        { userId: restAuth!.userId ?? null, isNode: false, networkId: listNet },
        listNodeId,
      );
      if (refusal) {
        return withCors(req, Response.json(refusal, { status: 403 }));
      }
      const pending = pendingSecretRequests(listNodeId);
      return withCors(req, Response.json({ ok: true, node_id: listNodeId, ...(pending ? { pending } : {}) }));
    }

    if (nodeSecretGet && req.method === "GET") {
      if (restAuth!.networkId) return userTokenRequired(req);
      const networkId = singleNetworkId(restScope);
      if (!networkId) return withCors(req, Response.json({ ok: false, error: "network_id_required" }, { status: 400 }));
      const result = getScopedSecrets(
        { userId: restAuth!.userId ?? null, isNode: false, networkId },
        decodeURIComponent(nodeSecretGet[2]),
      );
      if (!result.ok) {
        const status = result.error === "secret_admin_required" ? 403 : 404;
        return withCors(req, Response.json(result, { status }));
      }
      // 轮询端点（/secrets/:request_id）保持原样：它返回的是某次请求的回执，不挂 pending。
      return withCors(req, Response.json(result));
    }

    // ── #7053 Phase 1: Personal Secrets Vault (`user_secrets`) & Private-Node Grants ──
    // Strictly isolated from org `network_secrets`:
    //   - All `/api/user-secrets*` routes require a human token and are strictly scoped to `restAuth.userId`
    //     (network owner/admin CANNOT read, write, or grant another user's personal secrets).
    //   - Emergency admin revocation is exposed solely via `POST /api/networks/:netId/users/:userId/user-secrets/revoke-all`.
    const userSecretsRevokeAllMatch = url.pathname.match(/^\/api\/networks\/([^/]+)\/users\/([^/]+)\/user-secrets\/revoke-all$/);
    if (userSecretsRevokeAllMatch && req.method === "POST") {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (restAuth.networkId) return userTokenRequired(req);
      let netId: string;
      let targetUserId: string;
      try {
        netId = decodeURIComponent(userSecretsRevokeAllMatch[1]);
        targetUserId = decodeURIComponent(userSecretsRevokeAllMatch[2]);
      } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_params" }, { status: 400 }));
      }
      const callerRole = restCallerNetworkRole(restAuth, netId);
      if (!isAdmin && callerRole !== "owner" && callerRole !== "admin") {
        return withCors(req, Response.json({ ok: false, error: "permission_denied", message: "network owner/admin required" }, { status: 403 }));
      }
      const revoked = revokeActiveUserSecretGrantsForUserInNetwork(netId, targetUserId, "admin_revoked");
      const grantIds = revoked.map((g) => g.grant_id);
      logAudit(
        restAuth.userId,
        restAuth.username,
        "user_secrets_admin_revoked_all",
        "user",
        targetUserId,
        JSON.stringify({ reason: "admin_revoked", revoked_count: revoked.length, grant_ids: grantIds }),
        getClientIP(req),
        netId,
      );
      return withCors(req, Response.json({
        ok: true,
        network_id: netId,
        user_id: targetUserId,
        revoked_count: revoked.length,
        grant_ids: grantIds,
      }));
    }

    const userSecretsRoot = url.pathname === "/api/user-secrets";
    const userSecretGrantDeleteMatch = url.pathname.match(/^\/api\/user-secrets\/grants\/([^/]+)$/);
    const userSecretGrantCreateMatch = !userSecretGrantDeleteMatch
      ? url.pathname.match(/^\/api\/user-secrets\/([^/]+)\/grants$/)
      : null;
    const userSecretKeyMatch = !userSecretGrantDeleteMatch && !userSecretGrantCreateMatch
      ? url.pathname.match(/^\/api\/user-secrets\/([^/]+)$/)
      : null;
    if (userSecretsRoot || userSecretGrantDeleteMatch || userSecretGrantCreateMatch || userSecretKeyMatch) {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (restAuth.networkId || !restAuth.userId) return userTokenRequired(req);
      const networkId = url.searchParams.get("network_id")?.trim() || singleNetworkId(restScope);
      if (!networkId) {
        return withCors(req, Response.json({ ok: false, error: "network_id_required" }, { status: 400 }));
      }
      const callerRole = restCallerNetworkRole(restAuth, networkId);
      if (!callerRole) {
        return withCors(req, Response.json({ ok: false, error: "not a member of this network" }, { status: 403 }));
      }
      const currentUserId = restAuth.userId;

      if (userSecretsRoot && req.method === "GET") {
        const secrets = listUserSecrets(currentUserId, networkId);
        const grants = listUserSecretGrants(currentUserId, networkId);
        return withCors(req, Response.json({ ok: true, network_id: networkId, secrets, grants }));
      }

      if (userSecretKeyMatch && req.method === "PUT") {
        let key: string;
        try { key = decodeURIComponent(userSecretKeyMatch[1]); } catch { return withCors(req, Response.json({ ok: false, error: "invalid_secret_key" }, { status: 400 })); }
        let body: any;
        try { body = await req.json(); } catch { return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 })); }
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 }));
        }
        try {
          const res = upsertUserSecret(currentUserId, networkId, key, body.value, {
            hasDescription: Object.prototype.hasOwnProperty.call(body, "description"),
            description: body.description,
          });
          if (!res.ok) return withCors(req, Response.json(res, { status: 400 }));
          logAudit(
            currentUserId,
            restAuth.username,
            "user_secret_upserted",
            "user_secret",
            key,
            JSON.stringify({ version: res.secret.version, fingerprint: res.secret.fingerprint }),
            getClientIP(req),
            networkId,
          );
          return withCors(req, Response.json({ ok: true, network_id: networkId, secret: res.secret }));
        } catch (err) {
          if (err instanceof VaultError) {
            const status = err.code === "vault_master_key_missing" || err.code === "vault_master_key_invalid" || err.code === "vault_decrypt_failed" ? 503 : 400;
            return withCors(req, Response.json({ ok: false, error: err.code }, { status }));
          }
          throw err;
        }
      }

      if (userSecretKeyMatch && req.method === "DELETE") {
        let key: string;
        try { key = decodeURIComponent(userSecretKeyMatch[1]); } catch { return withCors(req, Response.json({ ok: false, error: "invalid_secret_key" }, { status: 400 })); }
        if (!validScopedSecretKey(key)) {
          return withCors(req, Response.json({ ok: false, error: "invalid_secret_key" }, { status: 400 }));
        }
        const del = deleteUserSecret(currentUserId, networkId, key);
        if (!del.deleted) {
          return withCors(req, Response.json({ ok: false, error: "user_secret_not_found" }, { status: 404 }));
        }
        logAudit(
          currentUserId,
          restAuth.username,
          "user_secret_deleted",
          "user_secret",
          key,
          JSON.stringify({ revoked_grants: del.revokedGrantIds.length, grant_ids: del.revokedGrantIds }),
          getClientIP(req),
          networkId,
        );
        return withCors(req, Response.json({
          ok: true,
          network_id: networkId,
          key,
          deleted: true,
          revoked_grants: del.revokedGrantIds.length,
          grant_ids: del.revokedGrantIds,
        }));
      }

      if (userSecretGrantCreateMatch && req.method === "POST") {
        let key: string;
        try { key = decodeURIComponent(userSecretGrantCreateMatch[1]); } catch { return withCors(req, Response.json({ ok: false, error: "invalid_secret_key" }, { status: 400 })); }
        if (!validScopedSecretKey(key)) {
          return withCors(req, Response.json({ ok: false, error: "invalid_secret_key" }, { status: 400 }));
        }
        let body: any;
        try { body = await req.json(); } catch { return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 })); }
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 }));
        }
        const nodeId = typeof body.node_id === "string" ? body.node_id.trim() : "";
        if (!nodeId) {
          return withCors(req, Response.json({ ok: false, error: "invalid_node_id" }, { status: 400 }));
        }
        const targetEnvName = body.target_env_name !== undefined ? String(body.target_env_name).trim() : key;
        if (!validScopedSecretKey(targetEnvName)) {
          return withCors(req, Response.json({ ok: false, error: "invalid_secret_key", message: "target_env_name must be a valid non-reserved uppercase env name" }, { status: 400 }));
        }

        // Hard precondition #1: target node exists in this network and is not deleted.
        const targetNode = db.get<{
          node_id: string;
          alias: string | null;
          network_id: string | null;
          owner_user_id: string | null;
          inbox_allowlist: string | null;
          lifecycle_state: string | null;
        }>(
          "SELECT node_id, alias, network_id, owner_user_id, inbox_allowlist, lifecycle_state FROM nodes WHERE node_id = ?1 AND network_id = ?2",
          nodeId, networkId,
        );
        if (!targetNode || targetNode.lifecycle_state === "deleted") {
          return withCors(req, Response.json({ ok: false, error: "node_not_found" }, { status: 404 }));
        }

        // Hard precondition #2: target node MUST be owned by the current user (even network admin cannot grant to someone else's node).
        if (!targetNode.owner_user_id || targetNode.owner_user_id !== currentUserId) {
          return withCors(req, Response.json({
            ok: false,
            error: "node_owner_required",
            message: "personal secrets can only be granted to nodes owned by you",
          }, { status: 403 }));
        }

        // Hard precondition #3: target node MUST be strictly private to owner (non-null inbox_allowlist containing only self).
        const ownerUserRow = db.get<{ username: string | null }>("SELECT username FROM users WHERE user_id = ?1", currentUserId);
        const ownerUsername = ownerUserRow?.username ?? restAuth.username ?? null;
        if (!isNodePrivateToOwner(targetNode.inbox_allowlist, { userId: currentUserId, username: ownerUsername })) {
          return withCors(req, Response.json({
            ok: false,
            error: "node_not_private_to_owner",
            message: "personal secrets can only be granted to a private node whose inbox_allowlist permits only you",
          }, { status: 400 }));
        }

        // Decrypt personal secret with strict AAD binding (`user:${currentUserId}:net:${networkId}:key:${key}`).
        let plaintext: string | null;
        try {
          plaintext = getUserSecretPlaintext(currentUserId, networkId, key);
        } catch (err) {
          if (err instanceof VaultError) {
            const status = err.code === "vault_master_key_missing" || err.code === "vault_master_key_invalid" || err.code === "vault_decrypt_failed" ? 503 : 400;
            return withCors(req, Response.json({ ok: false, error: err.code }, { status }));
          }
          throw err;
        }
        if (plaintext === null) {
          return withCors(req, Response.json({ ok: false, error: "user_secret_not_found" }, { status: 404 }));
        }

        const grant = createUserSecretGrant({
          userId: currentUserId,
          networkId,
          secretKey: key,
          nodeId: targetNode.node_id,
          targetEnvName,
        });

        // Push value via the existing `node_secrets` lane when the node supports it (never echoes plaintext).
        const revision = Number.isSafeInteger(body.revision) && body.revision >= 0 ? body.revision : 0;
        const dispatch = requestNodeSecrets(
          { userId: currentUserId, isNode: false, networkId },
          targetNode.node_id,
          "put",
          targetEnvName,
          plaintext,
          revision,
          false,
        );
        let delivery: { queued: true; request_id: string } | { queued: false; reason: string };
        if (dispatch.ok) {
          if (targetNode.alias) {
            pushEvent(targetNode.alias, { type: "node_secrets", request_id: dispatch.request_id }, networkId);
          }
          delivery = { queued: true, request_id: dispatch.request_id };
        } else {
          delivery = { queued: false, reason: dispatch.error };
        }

        logAudit(
          currentUserId,
          restAuth.username,
          "user_secret_granted",
          "user_secret_grant",
          grant.grant_id,
          JSON.stringify({ secret_key: key, node_id: targetNode.node_id, target_env_name: targetEnvName, queued: delivery.queued }),
          getClientIP(req),
          networkId,
        );
        return withCors(req, Response.json({ ok: true, grant, delivery }));
      }

      if (userSecretGrantDeleteMatch && req.method === "DELETE") {
        let grantId: string;
        try { grantId = decodeURIComponent(userSecretGrantDeleteMatch[1]); } catch { return withCors(req, Response.json({ ok: false, error: "invalid_grant_id" }, { status: 400 })); }
        const revoked = revokeUserSecretGrantByOwner(currentUserId, networkId, grantId, "user_revoked");
        if (!revoked) {
          return withCors(req, Response.json({ ok: false, error: "grant_not_found" }, { status: 404 }));
        }
        logAudit(
          currentUserId,
          restAuth.username,
          "user_secret_grant_revoked",
          "user_secret_grant",
          revoked.grant_id,
          JSON.stringify({ secret_key: revoked.secret_key, node_id: revoked.node_id, target_env_name: revoked.target_env_name, reason: "user_revoked" }),
          getClientIP(req),
          networkId,
        );
        return withCors(req, Response.json({ ok: true, grant: revoked }));
      }
    }

    if (url.pathname === "/api/dm" || url.pathname === "/api/dm/threads") {
      if (!restAuth || !requestToken(req).startsWith("utok_")) {
        return withCors(req, Response.json({ ok: false, error: "user_token_required" }, { status: 403 }));
      }
      if (req.method === "POST" && url.pathname === "/api/dm") {
        let body: any;
        try { body = await req.json(); } catch { return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 })); }
        if (!body || typeof body !== "object" || Array.isArray(body)) return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 }));
        const dmNet = typeof body.network_id === "string" && body.network_id ? body.network_id : singleNetworkId(restScope);
        if (!dmNet) return withCors(req, Response.json({ ok: false, error: "network_id_required" }, { status: 400 }));
        const sent = sendHumanDm({
          networkId: dmNet,
          sender: { userId: restAuth.userId, username: restAuth.username },
          toUserId: body.to_user_id, toUsername: body.to_username,
          message: body.message, attachments: body.attachments, clientRequestId: body.client_request_id,
        });
        if (!sent.ok) return withCors(req, Response.json({ ok: false, error: sent.error }, { status: sent.status }));
        return withCors(req, Response.json({ ok: true, message: sent.message, delivered: sent.delivered }));
      }
      if (req.method === "GET") {
        const dmNet = url.searchParams.get("network_id") || singleNetworkId(restScope);
        if (!dmNet) return withCors(req, Response.json({ ok: false, error: "network_id_required" }, { status: 400 }));
        if (!restCallerNetworkRole(restAuth, dmNet)) {
          return withCors(req, Response.json({ ok: false, error: "not a member of this network" }, { status: 403 }));
        }
        if (url.pathname === "/api/dm/threads") {
          // group_threads(RFC-042 第三个 PR,只增字段):我在里面的群,每个带 unread / last_at / last_message 预览 —— App 私信未读角标可以一起算。
          return withCors(req, Response.json({ ok: true, network_id: dmNet, threads: listDmThreads(dmNet, restAuth.userId), group_threads: listGroupThreads(dmNet, restAuth.userId) }));
        }
        const other = url.searchParams.get("with") ?? "";
        if (!other) return withCors(req, Response.json({ ok: false, error: "with_required" }, { status: 400 }));
        const limit = Number(url.searchParams.get("limit")) || 50;
        return withCors(req, Response.json({ ok: true, network_id: dmNet, with: other, messages: listDmThread(dmNet, restAuth.userId, other, limit, url.searchParams.get("before")) }));
      }
      return withCors(req, Response.json({ ok: false, error: "method_not_allowed" }, { status: 405 }));
    }

    const requirementsResponse = await handleRequirementsRequest({
      req,
      url,
      auth: restAuth,
      isAdmin,
      isNodeToken: requestToken(req).startsWith("ntok_"),
      scope: restScope,
    });
    if (requirementsResponse) return withCors(req, requirementsResponse);

    // ── REST: per-route timing (ops-only, same gate as /api/stats/sse) ──
    // ?minutes=N(默认 15,最多 1440):最近 N 分钟里每个路由的次数、总耗时、p95、最大、字节。
    // &by=caller:每个路由再带 callers —— 令牌种类 + UA 家族的次数 / 字节(route-timing.ts callerClass)。不带时输出逐字节不变。
    if (url.pathname === "/api/stats/routes" && req.method === "GET") {
      if (restAuth && !isAdmin) {
        return withCors(req, Response.json({ ok: false, error: "admin or master token required" }, { status: 403 }));
      }
      const minutes = Math.min(Math.max(Number(url.searchParams.get("minutes")) || 15, 1), 1440);
      const byCaller = url.searchParams.get("by") === "caller";
      return withCors(req, Response.json({ ok: true, ...routeStats(minutes * 60_000, Date.now(), { byCaller }) }));
    }

    // ── #2720 REST: 版本债务（只读聚合）──
    // 为什么要有这一条：370 个 session 里 159 个没有版本号，而「没有版本」不是一个桶 ——
    // 24 个是 claude-code（LLM 会话自己调工具，没有版本概念），9 个才是老 agent-node。
    // 把两者混算会得出“升级节点能修好 33 个”的错误结论（只能修好 9 个）。
    // 返回聚合数字，不含 alias 明细；节点令牌只看自己绑定的网络。
    if (url.pathname === "/api/stats/versions" && req.method === "GET") {
      if (restAuth && !isAdmin && !restAuth.networkId) {
        return withCors(req, Response.json({ ok: false, error: "admin or network token required" }, { status: 403 }));
      }
      const scopeNet = restAuth?.networkId ?? null;
      return withCors(req, Response.json({ ok: true, ...versionStats(scopeNet) }));
    }

    // ── #473 REST: SSE connection detail (ops-only) ──
    // The per-key breakdown /health used to expose anonymously: keys are
    // `{networkId}:{alias}` (+ `\0netobs:{networkId}` observer keys via
    // printableKey), i.e. the full network/agent topology. Ops-scoped:
    // legacy master token (restAuth null once requireAuth passed) or an
    // admin user. Regular members get 403 — the detail spans EVERY
    // network, so per-network filtering would be required to open it
    // wider; no consumer needs that today.
    if (url.pathname === "/api/stats/sse") {
      // restAuth === null here means the caller passed the legacy master
      // token (requireAuth already accepted it above) OR the hub runs in
      // DEV_OPEN mode. Both are treated as ops: master token is root, and
      // under DEV_OPEN this endpoint is anonymously readable BY DESIGN
      // (dev convenience — production never sets COMMHUB_DEV_OPEN, so the
      // topology detail stays gated in every real deployment).
      // 节点令牌:只看它绑定网络的那部分(投递可达性探针要用);不再因签发者是管理员而看到全部网络。
      if (restAuth?.networkId && !isAdmin) {
        const bound = restAuth.networkId;
        const sse = getSSEStats();
        const sessions = Object.fromEntries(Object.entries(sse.sessions).filter(([key]) => key.split(":").includes(bound)));
        return withCors(req, Response.json({ ok: true, total: Object.values(sessions).reduce((a, b) => a + b, 0), sessions, scope: "network", network_id: bound, identity_conflicts: recentNodeIdentityConflicts(bound) }));
      }
      if (restAuth && !isAdmin) {
        return withCors(req, Response.json({ ok: false, error: "admin or master token required" }, { status: 403 }));
      }
      const sse = getSSEStats();
      return withCors(req, Response.json({ ok: true, total: sse.total, sessions: sse.sessions, identity_conflicts: recentNodeIdentityConflicts() }));
    }

    // ── REST: all sessions status ──
    if (url.pathname === "/api/status") {
      // Round-2/4 review ③: stale-marking moved to startStaleSessionSweeper()
      // (background timer, ~60s cadence). Read paths no longer fire UPDATE.
      // Per-request UPDATE was a write-amp vector — see stale-sweeper.ts.
      cleanupCommittedRenameSessions(restScope.networkId ? [restScope.networkId] : restScope.networkIds ?? null);
      // `?light=1` returns a narrow projection (alias / status / agent / task /
      // server / updated_at + runtime + network_id) — used by the mobile APP
      // list view, where pulling 30+ fields × 150 agents was making cold open
      // take 12s+ on flaky cellular (Vincent tg, #220 PWA). Default response
      // is unchanged so the dashboard / scripts that read full telemetry are
      // unaffected.
      const nodeIdFilter = url.searchParams.get("node_id")?.trim();
      // agent-node < 2.5.0-preview.93 resolves its own alias every 30 s with the WHOLE network's full projection
      // (~93 KB gzip on production) and reads only sessions[].node_id / .alias — under a hard 2.5 s abort. Over the
      // RELAY frp tunnel to a China-side machine (~50 KB/s per connection) the body often isn't done in 2.5 s: the
      // node aborts, the Hub has already pushed the body into the tunnel and frps drops it (~60% of the tunnel,
      // 2026-10-01). That caller has an exact signature no other client sends (statusAliasResolverRead): give it
      // the light projection + node_id (~28 KB gzip), which is all it reads. `?full=1` always gets the full body.
      const aliasResolverRead = statusAliasResolverRead(url.searchParams, requestToken(req), req.headers.get("accept"));
      const isLight = url.searchParams.get("light") === "1" || aliasResolverRead;
      // A handoff picker needs stable IDs for visible peers. Its explicit network
      // must match the authenticated scope. Preserve the ordinary light payload
      // and keep this projection separate in the status cache below.
      const pickerIds = isLight && !!restAuth?.userId && !!restScope.networkId &&
        url.searchParams.get("network_id") === restScope.networkId &&
        url.searchParams.get("include_node_id") === "1";
      const withNodeId = !!nodeIdFilter || aliasResolverRead || pickerIds;
      const withStream = !!(restScope.networkId || restScope.networkIds?.length) && canSeeTaskStreams(restAuth, requestToken(req));
      // Only authenticated, network-scoped details include process identities.
      // Visibility belongs in the SQL because the read cache keys on it.
      const accountColumn = restAuth && (restScope.networkId || restScope.networkIds?.length)
        ? "os_user" : "NULL AS os_user";
      const params: any[] = [];
      let sql = isLight
        ? `SELECT alias, status, agent, task, server, updated_at, network_id${withNodeId || withStream ? ", node_id" : ""} FROM sessions WHERE 1=1`
        : `SELECT ${SESSION_REST_SELECT}, ${accountColumn} FROM sessions WHERE 1=1`;
      sql = addAgentNetworkScope(sql, params, restScope, { alias: "alias", nodeId: "node_id" });
      // `?alias=<name>` narrows to that one agent's rows (same projection, same scope). The app's
      // chat info / node detail read the full projection for ONE agent; unfiltered that is every
      // session in the network (533 KB, 94 KB gzip on the production network) per open and per
      // 10 s poll. Older hubs ignore the parameter and return every row — the app still picks its
      // row by alias, so old app × new hub and new app × old hub both keep working.
      const aliasFilter = url.searchParams.get("alias")?.trim();
      if (aliasFilter) {
        params.push(aliasFilter);
        sql += ` AND alias = ?${params.length}`;
      }
      // `?node_id=<id>` narrows to one node's rows the same way (same scope, same projection). Every
      // agent-node resolves its own current alias every 30 s; unfiltered that is the whole network's
      // full projection (~91 KB gzip per call on production) to read one row. Advertised in /health
      // `capabilities` ("status_node_id") because old hubs ignore the parameter and — in the light
      // projection, which has no node_id — the caller could not tell its row from anyone else's.
      if (nodeIdFilter) {
        params.push(nodeIdFilter);
        sql += ` AND node_id = ?${params.length}`;
      }
      sql += " ORDER BY updated_at DESC";
      // #431 —— 同一份正文不重复算(status-read-cache.ts):键 = 最终 SQL + 参数(含调用者能看到谁)+ 投影;
      // 写 sessions / 健康上报 / 健康过期就失效。正文逐字节等于当场重算(status-read-cache-http.test.ts)。
      // A reconnect or the end of grace can change degradation without a DB write.
      const now = Date.now();
      const statusVisCaller = modelVisibilityCallerFromAuth(restAuth);
      const statusVisScopeKey = !isLight && hasHiddenModelUsers()
        ? [userPreferencesVersion(), statusVisCaller.humanUserId, statusVisCaller.callerNodeId]
        : userPreferencesVersion();
      const memoKey = JSON.stringify([sql, params, isLight, withNodeId, withStream ? taskStreamVersion() : null, statusVisScopeKey]);
      const { body: statusBody, etag: statusEtag } = memoStatusBody(memoKey, () => {
      let timeDependent = false;
      let validUntil = Infinity;
      const rows = db.all<any>(sql, ...params);
      const statusVisResolver = isLight
        ? null
        : createModelVisibilityResolver({
            networkIds: rows.map((r: any) => r.network_id),
            caller: statusVisCaller,
          });
      // #500 step 2 — full projection only: queue_depth = open tasks on that node (task-queue-ahead.ts), one query for
      // all rows. The light / alias-resolver projections keep their exact bytes and do not read tasks.
      const depth = isLight ? null : queueDepthByNode(rows.map((r: any) => r.alias));
      // #2211 — the network's current team-rules revision, one query for all rows (not N+1).
      // Language models must not be able to infer "current" from a missing row: absent = no rules.
      // The table is created lazily on first use of the rules API, so a Hub that never
      // had a rules write may not have it yet — treat "no table" as "no rules".
      const rulesRevisionByNetwork = isLight ? null : (() => {
        try {
          return new Map<string, number>(
            db.all<{ network_id: string; revision: number }>("SELECT network_id, revision FROM network_rules")
              .map((r) => [r.network_id, Number(r.revision)]),
          );
        } catch {
          return new Map<string, number>();
        }
      })();
      // The node 密钥 page gates on node_secrets_capable, which nodes report in
      // nodes.config_snapshot (not a sessions column). Without projecting it here the
      // app never saw it and fell back to the runtime version — null for claude-code
      // nodes — so a capable node (e.g. claude-code-cli on agent-network ≥ .219) was
      // shown "upgrade required". Only emitted when true: other rows keep their bytes.
      const { nodeSecretsCapable, secretsHotCapable, secretGrantsCapable, secretBrokerByNode, agyLoginCapable, agyLoginState, agyQuotaByNode, codexQuotaByNode, grokQuotaByNode, opencodeUsageByNode, codexLoginCapable, codexLoginState, codexAccountByNode, codexProviderSwitchCapable, codexModelSourceByNode, grokLoginCapable, grokLoginState, grokAccountByNode, worktreeMetaByNode, nodeOwnerByNode } = (() => {
        const ids = isLight ? [] : [...new Set(rows.map((r: any) => r.node_id).filter((v: unknown): v is string => typeof v === "string" && v.length > 0))];
        const nodeCap = new Set<string>();
        const hotCap = new Set<string>();
        const grantsCap = new Set<string>();
        const brokerByNode = new Map<string, SecretBrokerCapability>();
        const agyLoginCap = new Set<string>();
        const agyState = new Map<string, "logged_in" | "needs_login" | "unknown">();
        const quotas = new Map<string, AgyQuotaSnapshot>();
        const codexQuotas = new Map<string, CodexQuotaSnapshot>();
        const grokQuotas = new Map<string, GrokQuotaSnapshot>();
        const opencodeUsages = new Map<string, ContextUsageSnapshot>();
        const codexLoginCap = new Set<string>();
        const codexState = new Map<string, CodexLoginState>();
        const codexAcct = new Map<string, string>();
        const codexSwitchCap = new Set<string>();
        const codexModelSrc = new Map<string, CodexModelSourceSnapshot>();
        const grokLoginCap = new Set<string>();
        const grokState = new Map<string, GrokLoginState>();
        const grokAcct = new Map<string, string>();
        const worktreeMeta = new Map<string, WorktreeMetadataProjection>();
        const ownerByNode = new Map<string, string | null>();
        for (let i = 0; i < ids.length; i += 500) {
          const chunk = ids.slice(i, i + 500);
          try {
            const found = db.all<{ node_id: string; owner_user_id: string | null; config_snapshot: string | null }>(
              `SELECT node_id, owner_user_id, config_snapshot FROM nodes WHERE node_id IN (${chunk.map((_, j) => `?${j + 1}`).join(",")})`, ...chunk);
            for (const r of found) {
              ownerByNode.set(r.node_id, r.owner_user_id ?? null);
              try {
                const snap = JSON.parse(r.config_snapshot || "{}");
                if (snap?.node_secrets_capable === true) nodeCap.add(r.node_id);
                if (snap?.secrets_hot_capable === true) hotCap.add(r.node_id);
                if (vaultGrantUnsupportedReason(snap) === null) grantsCap.add(r.node_id);
                const brokerCap = extractSecretBrokerCapability(snap);
                if (brokerCap.capable || brokerCap.unsupported_reason) brokerByNode.set(r.node_id, brokerCap);
                if (snap?.agy_login_capable === true) agyLoginCap.add(r.node_id);
                if (snap?.agy_login_state === "logged_in" || snap?.agy_login_state === "needs_login" || snap?.agy_login_state === "unknown") {
                  agyState.set(r.node_id, snap.agy_login_state);
                }
                const quota = sanitizeAgyQuota(snap?.agy_quota);
                if (quota) quotas.set(r.node_id, quota);
                const codexQuota = sanitizeCodexQuotaForSnapshot(snap);
                if (codexQuota) codexQuotas.set(r.node_id, codexQuota);
                const grokQuota = sanitizeGrokQuotaForSnapshot(snap);
                if (grokQuota) grokQuotas.set(r.node_id, grokQuota);
                const ocUsage = extractSanitizedContextUsage(snap);
                if (ocUsage) opencodeUsages.set(r.node_id, ocUsage);
                const codexProj = sanitizeCodexLoginProjection(snap);
                if (codexProj.codex_login_capable === true) codexLoginCap.add(r.node_id);
                if (codexProj.codex_login_state) codexState.set(r.node_id, codexProj.codex_login_state);
                if (codexProj.codex_account) codexAcct.set(r.node_id, codexProj.codex_account);
                if (snap?.codex_provider_switch_capable === true) codexSwitchCap.add(r.node_id);
                const codexSrc = sanitizeCodexModelSource(snap?.codex_model_source);
                if (codexSrc) codexModelSrc.set(r.node_id, codexSrc);
                const grokProj = sanitizeGrokLoginProjection(snap);
                if (grokProj.grok_login_capable === true) grokLoginCap.add(r.node_id);
                if (grokProj.grok_login_state) grokState.set(r.node_id, grokProj.grok_login_state);
                if (grokProj.grok_account) grokAcct.set(r.node_id, grokProj.grok_account);
                const wt = sanitizeWorktreeMetadata(snap, { includeSourceRepo: false });
                if (Object.keys(wt).length > 0) worktreeMeta.set(r.node_id, wt);
              } catch { /* malformed snapshot: not capable */ }
            }
          } catch { /* projection is best-effort; never fail /api/status */ }
        }
        return { nodeSecretsCapable: nodeCap, secretsHotCapable: hotCap, secretGrantsCapable: grantsCap, secretBrokerByNode: brokerByNode, agyLoginCapable: agyLoginCap, agyLoginState: agyState, agyQuotaByNode: quotas, codexQuotaByNode: codexQuotas, grokQuotaByNode: grokQuotas, opencodeUsageByNode: opencodeUsages, codexLoginCapable: codexLoginCap, codexLoginState: codexState, codexAccountByNode: codexAcct, codexProviderSwitchCapable: codexSwitchCap, codexModelSourceByNode: codexModelSrc, grokLoginCapable: grokLoginCap, grokLoginState: grokState, grokAccountByNode: grokAcct, worktreeMetaByNode: worktreeMeta, nodeOwnerByNode: ownerByNode };
      })();
      // `model` comes straight from the explicit sessions projection; `runtime` is
      // derived from the raw `agent` field. Both default to null for old nodes
      // that never reported a model — the dashboard falls back to a placeholder.
      const sessions = rows.map((s: any) => {
        const stream = withStream ? taskStreamStatus(s.network_id, s.node_id, s.alias, s.status, now, isLight) : null;
        const observedHealth = readNodeHealth(s.network_id ?? "default", s.alias);
        if (stream) validUntil = Math.min(validUntil, stream.validUntil);
        if (isLight) {
          return {
            alias: s.alias,
            status: s.status,
            agent: s.agent ?? null,
            // 列表预览只要一行;全文 task 占 light 载荷 52%(294 节点 128 KB)。全量 /api/status 不变。
            task: trimLightTask(s.task),
            server: s.server ?? null,
            updated_at: s.updated_at ?? null,
            runtime: normalizeRuntime(s.agent),
            network_id: s.network_id ?? null,
            // Filtered lookups, the legacy resolver and opt-in scoped pickers only.
            ...(withNodeId ? { node_id: s.node_id ?? null } : {}),
            // #460 — the app's list reads the light projection; a node whose fresh health says a layer is down
            // carries the failing layers here (the same ones dispatch refuses with node_degraded). Absent for every
            // healthy / unknown node, so the response is byte-identical unless something is actually degraded.
            ...degradedField(observedHealth, stream?.down),
          };
        }
        const externalSchedules = (() => {
          if (typeof s.external_schedules !== "string") return null;
          try { return JSON.parse(s.external_schedules); } catch { return null; }
        })();
        // #2211 — the four raw columns feed `team_rules` below; they must not leak into
        // the session object itself (a `toEqual` on this shape is how the API contract is
        // pinned in several suites).
        const {
          external_schedules: _externalSchedulesJson,
          team_rules_revision: _trRev, team_rules_status: _trStatus,
          team_rules_at: _trAt, team_rules_reason: _trReason,
          ...publicSession
        } = s;
        return {
          ...publicSession,
          os_user: reportedOsUser(s.os_user),
          external_schedules: externalSchedules,
          // app#225 follow-up — sqlite INTEGER 0/1 → boolean on the wire.
          // #2211 — one derived word per node: current / outdated / failed / never.
          // Omitted entirely for a session that never reported (keeps old clients' bytes stable).
          ...(() => {
            const view = deriveTeamRulesView(
              s.team_rules_revision == null && !s.team_rules_status
                ? null
                : { revision: s.team_rules_revision, status: s.team_rules_status, reason: s.team_rules_reason, at: s.team_rules_at },
              rulesRevisionByNetwork ? (rulesRevisionByNetwork.get(s.network_id) ?? null) : null,
            );
            return view ? { team_rules: view } : {};
          })(),
          rules_file_capable: s.rules_file_capable === 1,
          skills_capable: s.skills_capable === 1,
          files_capable: s.files_capable === 1,
          logs_capable: s.logs_capable === 1,
          ...(s.node_id && nodeSecretsCapable.has(s.node_id) ? { node_secrets_capable: true } : {}),
          ...(s.node_id && secretsHotCapable.has(s.node_id) ? { secrets_hot_capable: true } : {}),
          ...(s.node_id && secretGrantsCapable.has(s.node_id) ? { secret_grants_capable: true } : {}),
          ...(() => {
            const brokerCap = s.node_id ? secretBrokerByNode.get(s.node_id) : undefined;
            if (!brokerCap) return {};
            if (brokerCap.capable) {
              return { secret_broker_capable: true, secret_broker_scopes: brokerCap.scopes };
            }
            return brokerCap.unsupported_reason
              ? { secret_broker_unsupported_reason: brokerCap.unsupported_reason }
              : {};
          })(),
          ...(s.node_id && agyLoginCapable.has(s.node_id) ? { agy_login_capable: true } : {}),
          ...(s.node_id && agyLoginState.has(s.node_id) ? { agy_login_state: agyLoginState.get(s.node_id) } : {}),
          ...(s.node_id && codexLoginCapable.has(s.node_id) ? { codex_login_capable: true } : {}),
          ...(s.node_id && codexLoginState.has(s.node_id) ? { codex_login_state: codexLoginState.get(s.node_id) } : {}),
          ...(s.node_id && codexAccountByNode.has(s.node_id) ? { codex_account: codexAccountByNode.get(s.node_id) } : {}),
          ...(s.node_id && codexProviderSwitchCapable.has(s.node_id) ? { codex_provider_switch_capable: true } : {}),
          ...(s.node_id && codexModelSourceByNode.has(s.node_id) && !statusVisResolver?.shouldHideNodeModel(s.node_id, s.network_id ?? null, nodeOwnerByNode.get(s.node_id) ?? null)
            ? { codex_model_source: codexModelSourceByNode.get(s.node_id) } : {}),
          ...(s.node_id && grokLoginCapable.has(s.node_id) ? { grok_login_capable: true } : {}),
          ...(s.node_id && grokLoginState.has(s.node_id) ? { grok_login_state: grokLoginState.get(s.node_id) } : {}),
          ...(s.node_id && grokAccountByNode.has(s.node_id) ? { grok_account: grokAccountByNode.get(s.node_id) } : {}),
          ...(s.node_id && worktreeMetaByNode.has(s.node_id) ? worktreeMetaByNode.get(s.node_id) : {}),
          model: statusVisResolver?.shouldHideNodeModel(s.node_id ?? null, s.network_id ?? null, s.node_id ? (nodeOwnerByNode.get(s.node_id) ?? null) : null)
            ? null
            : (s.model ?? null),
          runtime: normalizeRuntime(s.agent),
          host: {
            hostname: s.hostname ?? null,
            ip: s.ip ?? null,
            cpu_load_1min: s.cpu_load_1min ?? null,
            cpu_cores: s.cpu_cores ?? null,
            mem_total_gb: s.mem_total_gb ?? null,
            mem_used_gb: s.mem_used_gb ?? null,
            mem_avail_gb: s.mem_avail_gb ?? null,
            disk_total_gb: s.disk_total_gb ?? null,
            disk_used_gb: s.disk_used_gb ?? null,
            disk_avail_gb: s.disk_avail_gb ?? null,
          },
          process_telemetry: {
            rss_bytes: s.process_rss_bytes ?? null,
            rss_mb: s.process_rss_mb ?? null,
            cpu_pct: s.process_cpu_pct ?? null,
            uptime_seconds: s.process_uptime_seconds ?? null,
            in_flight_count: s.process_in_flight_count ?? null,
          },
          // #448 — latest layered health the node reported (memory-only, 10 min TTL);
          // null = not reported / stale / older agent-node — never "healthy".
          ...(() => {
            const h = observedHealth;
            // health_observed_ms_ago 随时间走:带上它的正文不能缓存。
            if (h) timeDependent = true;
            return { health: h?.health ?? null, health_observed_ms_ago: h?.observed_ms_ago ?? null };
          })(),
          ...stream?.fields,
          ...degradedField(observedHealth, stream?.down),
          // #6022 — Antigravity weekly & 5h quota snapshot (sanitized; omitted when absent so non-agy / legacy rows stay byte-stable).
          ...(s.node_id && agyQuotaByNode.has(s.node_id) ? { agy_quota: agyQuotaByNode.get(s.node_id)! } : {}),
          // #5937 / #6162 — Codex 5h & weekly quota snapshot (sanitized; omitted when absent so non-codex / legacy rows keep GOLDEN_RESPONSE_KEYS.statusSession).
          ...(s.node_id && codexQuotaByNode.has(s.node_id) ? { codex_quota: codexQuotaByNode.get(s.node_id)! } : {}),
          // #6174 — Grok balance/quota snapshot (sanitized; omitted when absent so non-grok / legacy rows keep GOLDEN_RESPONSE_KEYS.statusSession).
          ...(s.node_id && grokQuotaByNode.has(s.node_id) ? { grok_quota: grokQuotaByNode.get(s.node_id)! } : {}),
          // #6046 — Runtime session usage & context snapshot (sanitized; omitted when absent so legacy rows keep GOLDEN_RESPONSE_KEYS.statusSession).
          // Projects both runtime-agnostic `context_usage` and back-compat `opencode_usage`.
          ...(s.node_id && opencodeUsageByNode.has(s.node_id)
            ? {
                opencode_usage: opencodeUsageByNode.get(s.node_id)!,
                context_usage: opencodeUsageByNode.get(s.node_id)!,
              }
            : {}),
          queue_depth: depth?.get(queueDepthKey(s.network_id, s.alias)) ?? 0,
        };
      });
      const summary = sessions.reduce((acc: any, session: any) => {
        const raw = String(session.status || "").toLowerCase();
        if (raw === "offline") acc.offline++;
        else if (["working", "blocked", "error", "waiting_input", "running", "busy"].includes(raw)) acc.working++;
        else acc.idle++;
        return acc;
      }, { idle: 0, working: 0, offline: 0, total: sessions.length });
      return { body: JSON.stringify({ ok: true, sessions, summary }), cacheable: !timeDependent, validUntil };
      }, now, { dependsOnTasks: !isLight });
      // 强 ETag = 正文哈希;If-None-Match 命中回 304 空体(旧 agent-node 不发,app / dashboard 接上后受益)。
      const statusHeaders: Record<string, string> = { ETag: statusEtag, "Cache-Control": "private, no-cache" };
      if (aliasResolverRead) statusHeaders["X-Status-Projection"] = "alias-resolver";
      if (ifNoneMatchHits(req.headers.get("if-none-match"), statusEtag)) {
        return withCors(req, new Response(null, { status: 304, headers: statusHeaders }));
      }
      // Content-Type 与 Response.json 的一致;同一份正文的 gzip 结果按 ETag 复用(http-gzip.ts)。
      const res = markGzipReusable(new Response(statusBody, { headers: { ...statusHeaders, "Content-Type": "application/json;charset=utf-8" } }), statusEtag);
      return withCors(req, res);
    }

    // ── REST: aggregate agents by physical server ──
    if (url.pathname === "/api/servers") {
      // Round-2/4 review ③: stale-marking moved to background sweeper.
      const params: any[] = [];
      let sql = `
        SELECT hostname, ip, cpu_load_1min, cpu_cores, mem_avail_gb, mem_used_gb,
               COALESCE(last_seen_at, updated_at) AS last_seen
        FROM sessions
        WHERE 1=1
      `;
      sql = addNetworkScope(sql, params, restScope);
      sql += " ORDER BY COALESCE(last_seen_at, updated_at) DESC";

      const grouped = new Map<string, {
        hostname: string;
        ip: string;
        agent_count: number;
        cpu_load_1min: number | null;
        cpu_cores: number | null;
        mem_avail_gb: number | null;
        mem_used_gb: number | null;
        last_seen: string | null;
      }>();

      const preferDisplayIp = (current: string, next: string) => {
        const isWeak = (ip: string) => !ip || ip === "unknown" || ip === "127.0.0.1" || ip === "::1";
        if (isWeak(current) && !isWeak(next)) return next;
        return current;
      };
      const hasHostTelemetry = (row: any) =>
        row.cpu_load_1min != null || row.cpu_cores != null || row.mem_avail_gb != null || row.mem_used_gb != null;

      for (const row of db.all<any>(sql, ...params)) {
        const hostname = row.hostname || "unknown";
        const ip = row.ip || "unknown";
        // Group primarily by hostname. A single host can report both a
        // routable/container IP and loopback (127.0.0.1); splitting those
        // into separate cards makes the dashboard show one useful load row
        // plus one "n/a" duplicate. Unknown hostnames still fall back to IP.
        const key = hostname !== "unknown" ? `host:${hostname}` : `ip:${ip}`;
        const existing = grouped.get(key);
        if (existing) {
          existing.agent_count += 1;
          existing.ip = preferDisplayIp(existing.ip, ip);
          if (parseSqliteTime(row.last_seen) > parseSqliteTime(existing.last_seen)) existing.last_seen = row.last_seen ?? existing.last_seen;
          if (hasHostTelemetry(row) && (
            existing.cpu_load_1min == null ||
            existing.cpu_cores == null ||
            existing.mem_avail_gb == null ||
            existing.mem_used_gb == null
          )) {
            existing.cpu_load_1min = row.cpu_load_1min ?? existing.cpu_load_1min;
            existing.cpu_cores = row.cpu_cores ?? existing.cpu_cores;
            existing.mem_avail_gb = row.mem_avail_gb ?? existing.mem_avail_gb;
            existing.mem_used_gb = row.mem_used_gb ?? existing.mem_used_gb;
          }
          continue;
        }
        grouped.set(key, {
          hostname,
          ip,
          agent_count: 1,
          cpu_load_1min: row.cpu_load_1min ?? null,
          cpu_cores: row.cpu_cores ?? null,
          mem_avail_gb: row.mem_avail_gb ?? null,
          mem_used_gb: row.mem_used_gb ?? null,
          last_seen: row.last_seen ?? null,
        });
      }

      return withCors(req, Response.json(Array.from(grouped.values())));
    }

    const serverDetailMatch = url.pathname.match(/^\/api\/server\/([^/]+)\/(health|agents)$/);
    if (serverDetailMatch && req.method === "GET") {
      const host = decodeURIComponent(serverDetailMatch[1]);
      const detailKind = serverDetailMatch[2];
      if (!host) return withCors(req, Response.json({ ok: false, error: "host required" }, { status: 400 }));

      // Round-2/4 review ③: stale-marking moved to background sweeper.
      if (detailKind === "agents") {
        const params: any[] = [host, host];
        let sql = `
          SELECT alias, agent, status, task, progress, model, hostname, ip, external_schedules,
                 cpu_load_1min, cpu_cores, mem_avail_gb, mem_used_gb, mem_total_gb,
                 disk_avail_gb, disk_used_gb, disk_total_gb,
                 process_rss_bytes, process_rss_mb, process_cpu_pct, process_uptime_seconds, process_in_flight_count,
                 COALESCE(last_seen_at, updated_at) AS last_seen
          FROM sessions
          WHERE (hostname = ?1 OR ip = ?2)
        `;
        sql = addNetworkScope(sql, params, restScope);
        sql += " ORDER BY alias";
        const agents = db.all<any>(sql, ...params).map((s) => ({
          alias: s.alias,
          runtime: normalizeRuntime(s.agent),
          raw_agent: s.agent ?? null,
          model: s.model ?? null,
          status: s.status ?? "offline",
          task: s.task ?? null,
          progress: s.progress ?? 0,
          external_schedules: (() => {
            if (typeof s.external_schedules !== "string") return null;
            try { return JSON.parse(s.external_schedules); } catch { return null; }
          })(),
          last_seen: s.last_seen ?? null,
          health: agentHealthChip(s.status, s.last_seen),
          hostname: s.hostname ?? null,
          ip: s.ip ?? null,
          telemetry: {
            cpu_load_1min: s.cpu_load_1min ?? null,
            cpu_cores: s.cpu_cores ?? null,
            cpu_pct: cpuPct(s.cpu_load_1min, s.cpu_cores),
            mem_total_gb: s.mem_total_gb ?? null,
            mem_used_gb: s.mem_used_gb ?? null,
            mem_avail_gb: s.mem_avail_gb ?? null,
            disk_total_gb: s.disk_total_gb ?? null,
            disk_used_gb: s.disk_used_gb ?? null,
            disk_avail_gb: s.disk_avail_gb ?? null,
            process_rss_bytes: s.process_rss_bytes ?? null,
            process_rss_mb: s.process_rss_mb ?? null,
            process_cpu_pct: s.process_cpu_pct ?? null,
            process_uptime_seconds: s.process_uptime_seconds ?? null,
            process_in_flight_count: s.process_in_flight_count ?? null,
          },
          process_telemetry: {
            rss_bytes: s.process_rss_bytes ?? null,
            rss_mb: s.process_rss_mb ?? null,
            cpu_pct: s.process_cpu_pct ?? null,
            uptime_seconds: s.process_uptime_seconds ?? null,
            in_flight_count: s.process_in_flight_count ?? null,
          },
        }));
        if (agents.length === 0) return withCors(req, Response.json({ ok: false, error: "server not found" }, { status: 404 }));
        return withCors(req, Response.json({ ok: true, host, agent_count: agents.length, agents }));
      }

      const latestParams: any[] = [host, host];
      let latestSql = `
        SELECT hostname, ip, COUNT(*) OVER () AS agent_count,
               cpu_load_1min, cpu_cores, mem_total_gb, mem_used_gb, mem_avail_gb,
               disk_total_gb, disk_used_gb, disk_avail_gb,
               COALESCE(last_seen_at, updated_at) AS last_seen
        FROM sessions
        WHERE (hostname = ?1 OR ip = ?2)
      `;
      latestSql = addNetworkScope(latestSql, latestParams, restScope);
      latestSql += " ORDER BY COALESCE(last_seen_at, updated_at) DESC LIMIT 1";
      const latest = db.get<any>(latestSql, ...latestParams);
      if (!latest) return withCors(req, Response.json({ ok: false, error: "server not found" }, { status: 404 }));

      const since24h = sqliteTime(new Date(Date.now() - 24 * 60 * 60 * 1000));
      const histParams: any[] = [host, host, since24h];
      let histSql = `
        SELECT created_at, cpu_load_1min, cpu_cores, mem_total_gb, mem_used_gb, mem_avail_gb,
               disk_total_gb, disk_used_gb, disk_avail_gb
        FROM agent_telemetry
        WHERE (hostname = ?1 OR ip = ?2) AND created_at >= ?3
      `;
      histSql = addNetworkScope(histSql, histParams, restScope);
      histSql += " ORDER BY created_at ASC";
      const historyRows = db.all<any>(histSql, ...histParams);
      const now = Date.now();
      const alert = serverAlertLevel(latest);

      return withCors(req, Response.json({
        ok: true,
        host,
        hostname: latest.hostname ?? null,
        ip: latest.ip ?? null,
        agent_count: latest.agent_count ?? 0,
        alert_level: alert.level,
        alerts: alert.alerts,
        latest: {
          cpu_load_1min: latest.cpu_load_1min ?? null,
          cpu_cores: latest.cpu_cores ?? null,
          cpu_pct: cpuPct(latest.cpu_load_1min, latest.cpu_cores),
          mem_total_gb: latest.mem_total_gb ?? null,
          mem_used_gb: latest.mem_used_gb ?? null,
          mem_avail_gb: latest.mem_avail_gb ?? null,
          disk_total_gb: latest.disk_total_gb ?? null,
          disk_used_gb: latest.disk_used_gb ?? null,
          disk_avail_gb: latest.disk_avail_gb ?? null,
          last_seen: latest.last_seen ?? null,
        },
        history: {
          "5m": bucketTelemetry(historyRows, now - 5 * 60 * 1000, 60 * 1000),
          "1h": bucketTelemetry(historyRows, now - 60 * 60 * 1000, 5 * 60 * 1000),
          "24h": bucketTelemetry(historyRows, now - 24 * 60 * 60 * 1000, 60 * 60 * 1000),
        },
      }));
    }

    // ── REST: file upload (#221) ──
    // POST multipart/form-data with a single `file` field. Bearer auth.
    // 12 MiB cap (two-stage: Content-Length pre-check + post-parse size
    // verify). Returns { ok, file_id, path, url, size, mime }. The
    // file_id is server-generated (crypto.randomUUID with hyphens
    // stripped) so a client-supplied filename never enters the storage
    // path. The download URL `/api/files/<file_id>` requires the same
    // Bearer auth and forces Content-Disposition: attachment +
    // X-Content-Type-Options: nosniff so uploaded files can never be
    // executed or served as HTML.
    // ── Direct external upload relay: presign + complete (0 file bytes through Hub) ──
// Never hand a storage credential to clients. ModelScope has no per-object signed URLs, so a direct
    // upload/download would ship the network's raw ModelScope token (Bearer / m_session_id) to every
    // uploader/downloader — one attachment leaks the whole repo (and usually the whole ModelScope account).
    // Any client-facing header carrying a configured secret forces the Hub path instead.
    function headersCarrySecret(headers: unknown, secrets: object | undefined): boolean {
      if (!headers || typeof headers !== "object") return false;
      const values = Object.values((secrets ?? {}) as Record<string, unknown>).filter((v): v is string => typeof v === "string" && v.length >= 8);
      for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
        if (typeof v !== "string") continue;
        const key = k.toLowerCase();
        if (values.some(sec => v.includes(sec))) return true;
        if ((key === "authorization" || key === "cookie") && values.length === 0) return true;
      }
      return false;
    }
    function resolveHubPublicOrigin(r: Request, u: URL): string {
      const configured = (process.env.COMMHUB_PUBLIC_URL ?? "").trim();
      if (configured) {
        try {
          const parsed = new URL(configured);
          if (parsed.protocol === "https:" || parsed.protocol === "http:") return parsed.origin;
        } catch {}
      }
      const host = (r.headers.get("host") ?? "").trim();
      if (host && !/[\s/@\\?#]/.test(host)) {
        const rawProto = (r.headers.get("x-forwarded-proto") ?? "").split(",")[0]?.trim().toLowerCase();
        const proto = rawProto === "https" || rawProto === "http" ? rawProto : (u.protocol === "https:" ? "https" : "http");
        try {
          return new URL(`${proto}://${host}`).origin;
        } catch {}
      }
      return u.origin;
    }

    if (url.pathname === "/api/uploads/presign" && req.method === "POST") {
      const authErr = requireAuth(req, { allowQueryToken: false });
      if (authErr) return withCors(req, authErr);

      const authCtx = resolveRequestAuth(req, { allowQueryToken: false });
      const rateKey = authCtx?.tokenId ?? `ip:${getClientIP(req, server)}`;
      // #6384 — Keep presign request anti-abuse limiting separate from actual
      // attachment upload quota: local-storage clients call presign (mode="hub")
      // followed by POST /api/upload, which must consume 1 upload quota slot,
      // not 2. Still cap presign-only flooding at 60/hour and fail fast when the
      // caller's 60/hour attachment upload quota is already exhausted.
      const presignRate = sharedPresignRateLimiter.check(rateKey);
      if (!presignRate.allowed) {
        const headers = uploadRateLimitHeaders(presignRate, PRESIGN_RATE_MAX_PER_WINDOW);
        return withCors(req, new Response(
          JSON.stringify({ ok: false, error: "rate_limited", message: `Upload presign rate limit exceeded (${PRESIGN_RATE_MAX_PER_WINDOW}/hour). Try again later.`, retry_after_ms: presignRate.retryAfterMs }),
          { status: 429, headers: { ...headers, "Content-Type": "application/json; charset=utf-8" } },
        ));
      }
      const uploadQuotaPreview = sharedUploadRateLimiter.peek(rateKey);
      if (!uploadQuotaPreview.allowed) {
        const headers = uploadRateLimitHeaders(uploadQuotaPreview, UPLOAD_RATE_MAX_PER_WINDOW);
        return withCors(req, new Response(
          JSON.stringify({ ok: false, error: "rate_limited", message: `Upload rate limit exceeded (${UPLOAD_RATE_MAX_PER_WINDOW}/hour). Try again later.`, retry_after_ms: uploadQuotaPreview.retryAfterMs }),
          { status: 429, headers: { ...headers, "Content-Type": "application/json; charset=utf-8" } },
        ));
      }

      let body: Record<string, unknown>;
      try {
        const parsed = await req.json();
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 }));
        }
        body = parsed as Record<string, unknown>;
      } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 }));
      }

      const principal = resolvePrincipal(req, { allowQueryToken: false });
      const requestedNetId = (typeof body.network_id === "string" && body.network_id.trim() ? body.network_id.trim() : null)
        ?? url.searchParams.get("network_id");
      const rawPurpose = body.purpose !== undefined && body.purpose !== null && body.purpose !== ""
        ? String(body.purpose)
        : url.searchParams.get("purpose");
      if (rawPurpose !== null && rawPurpose !== DM_FILE_SCOPE) {
        return withCors(req, Response.json({ ok: false, error: "bad_purpose", message: `purpose must be "${DM_FILE_SCOPE}" or absent` }, { status: 400 }));
      }

      let uploadNetId: string | null = null;
      switch (principal.kind) {
        case "anonymous":
          return withCors(req, Response.json({ ok: false, error: "auth_required" }, { status: 401 }));
        case "dev-open-anon":
          uploadNetId = null;
          break;
        case "legacy-master":
          if (!requestedNetId) {
            return withCors(req, Response.json({ ok: false, error: "network_id_required", message: "legacy master uploads must specify a network_id" }, { status: 400 }));
          }
          uploadNetId = requestedNetId;
          break;
        case "ntok":
          if (requestedNetId && requestedNetId !== principal.boundNetworkId) {
            return withCors(req, Response.json({ ok: false, error: "network_id_conflict", message: "network_id conflicts with the token-bound network" }, { status: 400 }));
          }
          uploadNetId = principal.boundNetworkId;
          break;
        case "admin-utok": {
          if (requestedNetId) {
            uploadNetId = requestedNetId;
            break;
          }
          const adminNetworks = getUserNetworkIds(principal.userId);
          if (adminNetworks.length === 1) {
            uploadNetId = adminNetworks[0];
          } else {
            return withCors(req, Response.json({ ok: false, error: "network_id_required", message: "admin has 0 or ≥2 network memberships; network_id required" }, { status: 400 }));
          }
          break;
        }
        case "utok": {
          const scope = resolveRestNetworkScope(requestedNetId, authCtx, false);
          if (scope.denied) {
            return withCors(req, Response.json({ ok: false, error: scope.denied }, { status: 403 }));
          }
          uploadNetId = requestedNetId ?? singleNetworkId(scope);
          if (!uploadNetId) {
            return withCors(req, Response.json({ ok: false, error: "network_id_required", message: "network_id required for a multi-network user token" }, { status: 400 }));
          }
          break;
        }
      }

      if (uploadNetId !== null) {
        const networkRow = db.get<any>("SELECT network_id FROM networks WHERE network_id = ?1", uploadNetId);
        if (!networkRow) {
          if (principal.kind === "admin-utok" || principal.kind === "legacy-master") {
            return withCors(req, Response.json({ ok: false, error: "unknown_network", message: "network_id does not exist" }, { status: 400 }));
          }
          return withCors(req, Response.json({ ok: false, error: "not_found" }, { status: 404 }));
        }
      }
      if (!canRestWriteNetworkAsHuman(authCtx, uploadNetId, principal.kind === "admin-utok")) {
        return withCors(req, Response.json({ ok: false, error: "permission_denied" }, { status: 403 }));
      }
      if (uploadNetId && isTenantQuotasEnabled()) {
        const preview = checkStorageQuotaPreview(db, { networkId: uploadNetId, bytes: Number(body.size) || 0 });
        if (!preview.ok) {
          recordTenantQuotaDenial(preview);
          return withCors(req, Response.json(publicQuotaErrorBody(preview), { status: 403 }));
        }
      }

      // If no external storage is enabled for this network, instruct the client to use local /api/upload.
      if (!uploadNetId) {
        return withCors(req, Response.json({ ok: true, mode: "hub", max_file_bytes: MAX_UPLOAD_BYTES, upload_url: "/api/upload" }));
      }
      const loaded = readActiveNetworkStorageConfig(uploadNetId, { requireEnabled: true });
      if (!loaded.ok) {
        const reqSize = Number(body.size);
        if (Number.isFinite(reqSize) && Number.isInteger(reqSize) && reqSize > 0 && reqSize <= MAX_UPLOAD_BYTES) {
          return withCors(req, Response.json({
            ok: true,
            mode: "hub",
            max_file_bytes: MAX_UPLOAD_BYTES,
            upload_url: "/api/upload",
            fallback_reason: loaded.error,
          }));
        }
        return withCors(req, Response.json({ ok: false, error: loaded.error, message: loaded.message }, { status: loaded.status }));
      }
      if (!loaded.config) {
        return withCors(req, Response.json({ ok: true, mode: "hub", max_file_bytes: MAX_UPLOAD_BYTES, upload_url: "/api/upload" }));
      }
      const cfg = loaded.config;

      const size = Number(body.size);
      if (!Number.isFinite(size) || !Number.isInteger(size) || size <= 0) {
        return withCors(req, Response.json({ ok: false, error: "invalid_size", message: "size must be a positive integer" }, { status: 400 }));
      }
      if (size > cfg.max_file_bytes) {
        return withCors(req, Response.json(
          { ok: false, error: "payload_too_large", message: `Upload exceeds the ${cfg.max_file_bytes} byte limit`, limit_bytes: cfg.max_file_bytes, observed_bytes: size },
          { status: 413 },
        ));
      }

      const rawSha = typeof body.sha256 === "string" ? body.sha256.trim().toLowerCase() : "";
      if (cfg.provider === "modelscope" && !/^[0-9a-f]{64}$/.test(rawSha)) {
        return withCors(req, Response.json({ ok: false, error: "sha256_required", message: "ModelScope direct upload requires 64-char hex sha256" }, { status: 400 }));
      }
      if (rawSha && !/^[0-9a-f]{64}$/.test(rawSha)) {
        return withCors(req, Response.json({ ok: false, error: "invalid_sha256", message: "sha256 must be 64 lowercase hex chars" }, { status: 400 }));
      }

      const name = typeof body.name === "string" ? body.name.slice(0, 255) : "";
      const mime = typeof body.mime === "string" && body.mime.trim() ? body.mime.trim().slice(0, 100) : "application/octet-stream";
      const fileId = generateFileId();
      const ext = sanitizeExt(name);
      const dateBucket = getDateBucket();

      const routeOpts = resolveCallerStorageRoute(req, url, authCtx);
      const presigned = await presignStorageUpload(cfg, {
        networkId: uploadNetId,
        dateBucket,
        fileId,
        ext,
        size,
        sha256: rawSha,
        mime,
        route: routeOpts,
      });
      if (!presigned.ok) {
        // Degrade cleanly to Hub local /api/upload for transient upstream/storage outages when file fits Hub cap.
        // Keep security/validation errors (4xx, e.g. SSRF blocks) loud and fail-closed.
        if (presigned.status >= 500 && size <= MAX_UPLOAD_BYTES) {
          return withCors(req, Response.json({
            ok: true,
            mode: "hub",
            max_file_bytes: MAX_UPLOAD_BYTES,
            upload_url: "/api/upload",
            fallback_reason: presigned.error,
          }));
        }
        return withCors(req, Response.json({ ok: false, error: presigned.error, message: presigned.message }, { status: presigned.status }));
      }
      const needsServerRelay = !presigned.skip_upload && !!presigned.upload
        && headersCarrySecret(presigned.upload.headers, cfg.secrets);
      const fallbackNeedsSecret = !!presigned.fallback_upload
        && headersCarrySecret(presigned.fallback_upload.headers, cfg.secrets);

      // #6384 — Direct-storage uploads bypass POST /api/upload, so charge 1 slot
      // of the actual attachment upload quota only once a direct upload is actually
      // issued (after all local-mode / hub-fallback branches).
      const directUploadRate = sharedUploadRateLimiter.check(rateKey);
      if (!directUploadRate.allowed) {
        const headers = uploadRateLimitHeaders(directUploadRate, UPLOAD_RATE_MAX_PER_WINDOW);
        return withCors(req, new Response(
          JSON.stringify({ ok: false, error: "rate_limited", message: `Upload rate limit exceeded (${UPLOAD_RATE_MAX_PER_WINDOW}/hour). Try again later.`, retry_after_ms: directUploadRate.retryAfterMs }),
          { status: 429, headers: { ...headers, "Content-Type": "application/json; charset=utf-8" } },
        ));
      }

      let reservedQuotaFileId: string | null = null;
      if (uploadNetId && isTenantQuotasEnabled()) {
        const resv = reserveStorageQuota(db, { fileId, networkId: uploadNetId, bytes: size });
        if (!resv.ok) {
          recordTenantQuotaDenial(resv);
          return withCors(req, Response.json(publicQuotaErrorBody(resv), { status: 403 }));
        }
        reservedQuotaFileId = fileId;
      }

      const idxPath = indexEntryPath(fileId);
      if (!idxPath) {
        if (reservedQuotaFileId) releaseStorageReservation(db, { fileId: reservedQuotaFileId, status: "cancelled" });
        return withCors(req, Response.json({ ok: false, error: "index_path_error" }, { status: 500 }));
      }
      try {
        mkdirSync(pathDirname(idxPath), { recursive: true });
        const tmpIdx = `${idxPath}.tmp`;
        writeFileSync(tmpIdx, JSON.stringify({
          file_id: fileId,
          date_bucket: dateBucket,
          ext,
          name,
          mime,
          size,
          owner: authCtx?.username ?? null,
          owner_id: authCtx?.userId ?? null,
          network_id: uploadNetId,
          ...(rawPurpose === DM_FILE_SCOPE ? { scope: DM_FILE_SCOPE } : {}),
          status: "pending",
          storage: presigned.storage_meta,
          uploaded_at: new Date().toISOString(),
        }, null, 2));
        renameSync(tmpIdx, idxPath);
      } catch (e: any) {
        if (reservedQuotaFileId) releaseStorageReservation(db, { fileId: reservedQuotaFileId, status: "cancelled" });
        return withCors(req, Response.json({ ok: false, error: "index_write_failed", message: e?.message?.slice(0, 200) ?? "index write failed" }, { status: 500 }));
      }
      if (reservedQuotaFileId && uploadNetId) cloudTenantRateMonitor.recordWrite(uploadNetId);

      // #6970 — When upstream PUT requires a network secret (e.g. ModelScope LFS same-host blobs),
      // issue a 15-min single-use relay ticket and return a Hub streaming relay URL with empty headers
      // so the secret never leaves the server and 100–500 MiB uploads stream with 0 local disk bytes.
      let clientUpload = presigned.upload;
      let clientFallbackUpload = fallbackNeedsSecret ? null : (presigned.fallback_upload ?? null);
      if (needsServerRelay && presigned.upload) {
        const relayEntry = uploadRelayTickets.issue({
          fileId,
          networkId: uploadNetId,
          provider: presigned.provider,
          upstreamUrl: presigned.upload.url,
          upstreamMethod: presigned.upload.method,
          upstreamHeaders: presigned.upload.headers,
          expectedSize: size,
          expectedSha256: rawSha,
        });
        const relayUrl = `${resolveHubPublicOrigin(req, url)}/api/uploads/relay/${encodeURIComponent(fileId)}?ticket=${encodeURIComponent(relayEntry.ticket)}`;
        clientUpload = { method: "PUT", url: relayUrl, headers: {} };
        clientFallbackUpload = null;
      }

      const res = Response.json({
        ok: true,
        mode: "direct",
        provider: presigned.provider,
        file_id: fileId,
        max_file_bytes: cfg.max_file_bytes,
        skip_upload: presigned.skip_upload,
        upload: clientUpload,
        ...(clientFallbackUpload ? { fallback_upload: clientFallbackUpload } : {}),
        ...(presigned.route ? { route: presigned.route } : {}),
        complete_url: "/api/uploads/complete",
      });
      res.headers.set("Cache-Control", "no-store");
      res.headers.set("Pragma", "no-cache");
      return withCors(req, res);
    }

    if (url.pathname === "/api/uploads/complete" && req.method === "POST") {
      const authErr = requireAuth(req, { allowQueryToken: false });
      if (authErr) return withCors(req, authErr);

      let body: Record<string, unknown>;
      try {
        const parsed = await req.json();
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 }));
        }
        body = parsed as Record<string, unknown>;
      } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 }));
      }
      const fileId = typeof body.file_id === "string" ? body.file_id.trim() : "";
      if (!FILE_ID_REGEX.test(fileId)) {
        return withCors(req, Response.json({ ok: false, error: "bad_file_id" }, { status: 400 }));
      }
      const idxPath = indexEntryPath(fileId);
      if (!idxPath || !existsSync(idxPath)) {
        return withCors(req, Response.json({ ok: false, error: "not_found" }, { status: 404 }));
      }
      let entry: any;
      try { entry = JSON.parse(readFileSync(idxPath, "utf-8")); } catch {
        return withCors(req, Response.json({ ok: false, error: "not_found" }, { status: 404 }));
      }
      if (!validateIndexEntry(entry) || !entry.storage) {
        return withCors(req, Response.json({ ok: false, error: "not_found" }, { status: 404 }));
      }

      const principal = resolvePrincipal(req, { allowQueryToken: false });
      const isUploader =
        principal.kind === "admin-utok"
        || (principal.kind === "utok" && entry.owner_id === principal.userId)
        || (principal.kind === "ntok" && entry.network_id === principal.boundNetworkId && entry.owner_id === principal.userId)
        || (principal.kind === "dev-open-anon" && !entry.owner_id && !entry.network_id);
      if (!isUploader) {
        return withCors(req, Response.json({ ok: false, error: "not_found" }, { status: 404 }));
      }

      if (entry.status !== "ready") {
        if (!entry.network_id) {
          return withCors(req, Response.json({ ok: false, error: "storage_network_missing" }, { status: 500 }));
        }
        const loaded = readActiveNetworkStorageConfig(entry.network_id, { requireEnabled: false });
        if (!loaded.ok) {
          return withCors(req, Response.json({ ok: false, error: loaded.error, message: loaded.message }, { status: loaded.status }));
        }
        if (!loaded.config) {
          return withCors(req, Response.json({ ok: false, error: "storage_not_configured", message: "存储配置已清除" }, { status: 503 }));
        }
        const completed = await runCompleteStorageUpload(loaded.config, {
          fileId,
          size: entry.size,
          storage: entry.storage,
        });
        if (!completed.ok) {
          return withCors(req, Response.json({ ok: false, error: completed.error, message: completed.message }, { status: completed.status }));
        }
        if (isTenantQuotasEnabled()) {
          const settled = settleStorageReservation(db, { fileId, networkId: entry.network_id, actualBytes: Number(entry.size) || 0 });
          if (!settled.ok) { recordTenantQuotaDenial(settled); return withCors(req, Response.json(publicQuotaErrorBody(settled), { status: 403 })); }
          if (!settled.idempotent) cloudTenantRateMonitor.recordWrite(entry.network_id);
        }

        const updated = { ...entry, status: "ready", uploaded_at: new Date().toISOString() };
        try {
          const tmpIdx = `${idxPath}.tmp`;
          writeFileSync(tmpIdx, JSON.stringify(updated, null, 2));
          renameSync(tmpIdx, idxPath);
        } catch (e: any) {
          return withCors(req, Response.json({ ok: false, error: "index_write_failed", message: e?.message?.slice(0, 200) ?? "index write failed" }, { status: 500 }));
        }
      }

      return withCors(req, Response.json({
        ok: true,
        file_id: fileId,
        url: `/api/files/${fileId}`,
        name: entry.name || `${fileId}${entry.ext || ""}`,
        mime: entry.mime || "application/octet-stream",
        size: entry.size,
        storage_provider: entry.storage.provider,
      }));
    }

    if (url.pathname === "/api/upload" && req.method === "POST") {
      // #503 Finding 3 = Option A (lead 40be9845): every 4xx returned
      // BEFORE `req.formData()` drains the request body MUST include
      // `Connection: close`. Otherwise the client's still-inbound bytes
      // land on a keepalive connection the server already answered on,
      // poisoning the next pooled request. Bug is pre-existing (411/
      // 413/415/429/401 all have this shape) — the #503 authz block
      // just made it visible under aggregate `bun test` with a 12MiB
      // upload immediately followed by another request. Per-file green
      // hides this class of bug.
      const earlyReject = (res: Response): Response => uploadEarlyReject(req, res);
      const authErr = requireAuth(req);
      if (authErr) return earlyReject(authErr);

      // Rate-limit key prefers the token id (so 60/h is per-token, not
      // per-IP); falls back to IP for legacy or anonymous-but-dev-open.
      const authCtx = resolveRequestAuth(req);
      const rateKey = authCtx?.tokenId ?? `ip:${getClientIP(req, server)}`;
      const rate = sharedUploadRateLimiter.check(rateKey);
      if (!rate.allowed) {
        const headers = uploadRateLimitHeaders(rate);
        return earlyReject(new Response(
          JSON.stringify({ ok: false, error: "rate_limited", message: "Upload rate limit exceeded (60/hour). Try again later.", retry_after_ms: rate.retryAfterMs }),
          { status: 429, headers: { ...headers, "Content-Type": "application/json; charset=utf-8" } },   // #426 — legacy clients default to ISO-8859-1 without charset
        ));
      }

      // Two-stage size cap per 通信龙 dispatch c38de7a9:
      //   stage 1 — reject before reading body when Content-Length
      //             exceeds the cap (saves bandwidth, fails fast)
      //   stage 2 — re-verify the parsed File.size after Bun has parsed
      //             the multipart envelope (defends against a missing
      //             or lied Content-Length header)
      const contentLength = req.headers.get("Content-Length");
      if (!contentLength) {
        return earlyReject(Response.json(
          { ok: false, error: "length_required", message: "Content-Length header is required for /api/upload" },
          { status: 411 },
        ));
      }
      const declaredBytes = Number(contentLength);
      if (!Number.isFinite(declaredBytes) || declaredBytes < 0) {
        return earlyReject(Response.json({ ok: false, error: "bad_content_length" }, { status: 400 }));
      }
      if (declaredBytes > MAX_REQUEST_CONTENT_LENGTH) {
        return earlyReject(Response.json(
          { ok: false, error: "payload_too_large", message: `Upload exceeds the ${MAX_UPLOAD_BYTES} byte limit`, limit_bytes: MAX_UPLOAD_BYTES },
          { status: 413 },
        ));
      }

      // #503 — decide which network this upload is attributed to, then
      // check the caller may write there. Attribution and authorization
      // are two questions; neither substitutes for the other. Placed
      // after the in-memory rate limiter (above) and before the body is
      // read, so an unauthorized caller never gets a DB query per byte
      // uploaded and never gets their multipart envelope parsed.
      const principal = resolvePrincipal(req);
      const requestedNetId = url.searchParams.get("network_id");
      // ?purpose=dm:这个文件是为一条人与人私信传的(见 UploadIndexEntry.scope)。缺省 = 旧行为。
      // 拼错的值拒掉,不静默当成缺省 —— 否则私信图会不声不响地变成全网可见。
      const purpose = url.searchParams.get("purpose");
      if (purpose !== null && purpose !== DM_FILE_SCOPE) {
        return earlyReject(Response.json({ ok: false, error: "bad_purpose", message: `purpose must be "${DM_FILE_SCOPE}" or absent` }, { status: 400 }));
      }
      let uploadNetId: string | null = null;

      switch (principal.kind) {
        case "anonymous":
          // Unreachable: requireAuth above already 401s. Kept so the
          // switch stays exhaustive and a future auth change fails loud.
          return earlyReject(Response.json({ ok: false, error: "auth_required" }, { status: 401 }));
        case "dev-open-anon":
          // Local dev only. Deliberately does NOT claim a real network,
          // even if one was requested — an unauthenticated caller must
          // not be able to file blobs into a tenant's network.
          uploadNetId = null;
          break;
        case "legacy-master":
          // Unreachable today: requireAuth 401s master tokens on every
          // non-GET /api/ request (RFC-001 made them read-only). Kept
          // fail-closed so relaxing that rule cannot silently start
          // producing unattributed blobs.
          if (!requestedNetId) {
            return earlyReject(Response.json({
              ok: false, error: "network_id_required",
              message: "legacy master uploads must specify a network_id query param",
            }, { status: 400 }));
          }
          uploadNetId = requestedNetId;
          break;
        case "ntok":
          if (requestedNetId && requestedNetId !== principal.boundNetworkId) {
            return earlyReject(Response.json({
              ok: false, error: "network_id_conflict",
              message: "network_id query param conflicts with the token-bound network",
            }, { status: 400 }));
          }
          uploadNetId = principal.boundNetworkId;
          break;
        case "admin-utok": {
          // #503 Finding 2 = Option F (lead 40be9845): admin follows the same
          // "auto-derive when unambiguous / require param when ambiguous" rule
          // as utok_. Rule 4's REASON (no unowned files) is preserved — the
          // derived network is a real membership. Strict on genuine ambiguity:
          // 0 or ≥2 memberships → 400. Preserves prod upload contract (in
          // prod admin is in exactly 1 network; auto-derive succeeds).
          if (requestedNetId) {
            // Admin bypasses membership; network existence validated below.
            uploadNetId = requestedNetId;
            break;
          }
          const adminNetworks = getUserNetworkIds(principal.userId);
          if (adminNetworks.length === 1) {
            uploadNetId = adminNetworks[0];
          } else {
            return earlyReject(Response.json({
              ok: false, error: "network_id_required",
              message: "admin has 0 or ≥2 network memberships; network_id query param required",
            }, { status: 400 }));
          }
          break;
        }
        case "utok": {
          if (requestedNetId) {
            // A non-member asking for someone else's network never gets
            // here: the REST scope guard (`restScope.denied`) already
            // 403'd, with the same body whether the network exists or
            // not. Re-checking membership here would be a second, drifting
            // copy of a decision this codebase makes in one place.
            uploadNetId = requestedNetId;
            break;
          }
          uploadNetId = singleNetworkId(resolveRestNetworkScope(url.searchParams.get("network_id"), authCtx, false));
          if (!uploadNetId) {
            return earlyReject(Response.json({
              ok: false, error: "network_id_required",
              message: "network_id query param required for a multi-network user token; 'first network' is not assumed",
            }, { status: 400 }));
          }
          break;
        }
      }

      if (uploadNetId !== null) {
        const networkRow = db.get<any>("SELECT network_id FROM networks WHERE network_id = ?1", uploadNetId);
        if (!networkRow) {
          if (principal.kind === "admin-utok" || principal.kind === "legacy-master") {
            return earlyReject(Response.json({
              ok: false, error: "unknown_network",
              message: "network_id does not exist",
            }, { status: 400 }));
          }
          // Byte-identical to the non-member 404 above: distinguishing
          // the two would hand an unprivileged caller a network-existence
          // oracle.
          return earlyReject(Response.json({ ok: false, error: "not_found" }, { status: 404 }));
        }
      }

      // 上传是人类侧写入(给私信 / 给授权 Agent 的任务挂附件),受限成员也可以;下载另有授权判定。
      if (!canRestWriteNetworkAsHuman(authCtx, uploadNetId, principal.kind === "admin-utok")) {
        return earlyReject(Response.json({ ok: false, error: "permission_denied" }, { status: 403 }));
      }
      if (uploadNetId && isTenantQuotasEnabled()) {
        const pre = checkStorageQuotaPreview(db, { networkId: uploadNetId, bytes: 0 });
        if (!pre.ok) {
          recordTenantQuotaDenial(pre);
          return earlyReject(Response.json(publicQuotaErrorBody(pre), { status: 403 }));
        }
      }

      const contentType = req.headers.get("Content-Type") ?? "";
      if (!/^multipart\/form-data/i.test(contentType)) {
        return earlyReject(Response.json(
          { ok: false, error: "unsupported_media_type", message: "Use multipart/form-data with a 'file' field" },
          { status: 415 },
        ));
      }

      let form: FormData;
      try {
        form = await req.formData();
      } catch (e: any) {
        return withCors(req, Response.json(
          { ok: false, error: "multipart_parse_failed", message: e?.message?.slice(0, 200) ?? "multipart parse failed" },
          { status: 400 },
        ));
      }
      const file = form.get("file");
      if (!file || typeof file === "string") {
        return withCors(req, Response.json(
          { ok: false, error: "missing_file", message: "Expected a 'file' field with binary content" },
          { status: 400 },
        ));
      }

      // Stage 2 — re-verify parsed size against the documented cap.
      if (file.size > MAX_UPLOAD_BYTES) {
        return withCors(req, Response.json(
          { ok: false, error: "payload_too_large", message: `Upload exceeds the ${MAX_UPLOAD_BYTES} byte limit`, limit_bytes: MAX_UPLOAD_BYTES, observed_bytes: file.size },
          { status: 413 },
        ));
      }
      let chargedUploadBytes = 0;
      let chargedUploadDay = "";
      const refundLocalUpload = () => {
        if (uploadNetId && chargedUploadBytes > 0) {
          const b = chargedUploadBytes;
          chargedUploadBytes = 0;
          refundStorageQuota(db, { networkId: uploadNetId, bytes: b, dayUtc: chargedUploadDay });
        }
      };
      if (uploadNetId && isTenantQuotasEnabled()) {
        const now = new Date();
        const storageQuota = checkAndConsumeStorageQuota(db, { networkId: uploadNetId, bytes: file.size, now });
        if (!storageQuota.ok) {
          recordTenantQuotaDenial(storageQuota);
          return withCors(req, Response.json(publicQuotaErrorBody(storageQuota), { status: 403 }));
        }
        chargedUploadBytes = file.size;
        chargedUploadDay = utcDayKey(now);
      }

      const fileId = generateFileId();
      const ext = sanitizeExt(file.name);
      let storage;
      try {
        storage = buildStoragePath(fileId, ext);
      } catch (e: any) {
        refundLocalUpload();
        // Should be unreachable — we generated the id ourselves — but
        // surface as 500 if our own primitives reject our own input.
        console.error("[/api/upload] buildStoragePath rejected:", e?.message);
        return withCors(req, Response.json({ ok: false, error: "internal_path_error" }, { status: 500 }));
      }

      try {
        mkdirSync(pathDirname(storage.absolutePath), { recursive: true });
        const buf = Buffer.from(await file.arrayBuffer());
        // #693 — write blob to .tmp then rename for crash-safe durability.
        const tmpPath = storage.absolutePath + ".tmp";
        writeFileSync(tmpPath, buf);
        // Defense-in-depth: after writing, confirm the path still sits
        // inside the uploads root (catches a symlink swap or root env
        // poisoning across processes).
        if (!isPathInsideUploadsRoot(tmpPath) || !isPathInsideUploadsRoot(storage.absolutePath)) {
          try { unlinkSync(tmpPath); } catch { /* best-effort */ }
          refundLocalUpload();
          console.error("[/api/upload] write escaped uploads root:", storage.absolutePath);
          return withCors(req, Response.json({ ok: false, error: "internal_path_escape" }, { status: 500 }));
        }

        // Persist the index entry so /api/files/<file_id> can do an
        // O(1) lookup without scanning every date bucket.
        const idxPath = indexEntryPath(fileId);
        if (idxPath) {
          mkdirSync(pathDirname(idxPath), { recursive: true });
          writeFileSync(idxPath, JSON.stringify({
            file_id: fileId,
            date_bucket: storage.dateBucket,
            ext: storage.ext,
            name: typeof file.name === "string" ? file.name.slice(0, 255) : "",
            mime: typeof file.type === "string" ? file.type.slice(0, 100) : "application/octet-stream",
            size: file.size,
            sha256: createHash("sha256").update(buf).digest("hex"),
            owner: authCtx?.username ?? null,
            owner_id: authCtx?.userId ?? null,
            // Key omitted (not null) when unattributed — see UploadIndexEntry.
            ...(uploadNetId ? { network_id: uploadNetId } : {}),
            ...(purpose === DM_FILE_SCOPE ? { scope: DM_FILE_SCOPE } : {}),
            uploaded_at: new Date().toISOString(),
          }, null, 2));
        } else {
          // No index path → refuse to leave an unindexed blob.
          try { unlinkSync(tmpPath); } catch { /* best-effort */ }
          refundLocalUpload();
          return withCors(req, Response.json({ ok: false, error: "index_path_error" }, { status: 500 }));
        }
        // Index first, then publish blob via rename — if rename fails, drop index.
        try {
          renameSync(tmpPath, storage.absolutePath);
        } catch (renameErr: any) {
          try { unlinkSync(tmpPath); } catch { /* best-effort */ }
          try { if (idxPath) unlinkSync(idxPath); } catch { /* best-effort */ }
          throw renameErr;
        }
      } catch (e: any) {
        refundLocalUpload();
        console.error("[/api/upload] write failed:", e?.message);
        return withCors(req, Response.json({ ok: false, error: "write_failed", message: e?.message?.slice(0, 200) ?? "write failed" }, { status: 500 }));
      }
      if (uploadNetId && chargedUploadBytes > 0) cloudTenantRateMonitor.recordWrite(uploadNetId);

      return withCors(req, Response.json({
        ok: true,
        file_id: fileId,
        path: storage.absolutePath,
        url: `/api/files/${fileId}`,
        size: file.size,
        mime: typeof file.type === "string" ? file.type : "application/octet-stream",
      }));
    }

    // ── REST: file download (#221 + #495 + #500 CR2 HEAD) ──
    // GET or HEAD /api/files/:file_id with Bearer auth + ownership
    // check. Always forces Content-Disposition: attachment +
    // X-Content-Type-Options: nosniff so the served file can never be
    // executed or rendered as HTML. The file_id is validated against
    // the same strict regex used at generation time before any
    // filesystem access.
    //
    // Ownership gate is factored into `authorizeFileDownload` (see
    // src/server.ts near resolveRequestAuth). HEAD MUST route through
    // the same helper — pre-#500-CR2, HEAD fell through to a fallback
    // 200 page whose body happened to be byte-identical to the
    // "unknown file" case, so no enumeration oracle formed in practice.
    // That was coincidence, not a gate. A change to the fallback (e.g.
    // adding "Requested resource: <hint>") would materialize the oracle
    // with zero failing tests. Any future Range, conditional-request,
    // or dashboard-proxy path for /api/files MUST route through this
    // handler (via authorizeFileDownload) — do not duplicate the
    // allow-list inline, or the branches will drift.
    // ── Direct download target resolution (0 file bytes through Hub) ──
    // Matched BEFORE /api/files/:id so `/api/files/<id>/direct` resolves cleanly.
    const fileDirectMatch = url.pathname.match(/^\/api\/files\/([^/]+)\/direct$/);
    if (fileDirectMatch && req.method === "GET") {
      const authErr = requireAuth(req, { allowQueryToken: false });
      if (authErr) return withCors(req, authErr);

      const fileId = decodeURIComponent(fileDirectMatch[1]);
      if (!FILE_ID_REGEX.test(fileId)) {
        return withCors(req, Response.json({ ok: false, error: "bad_file_id" }, { status: 400 }));
      }
      const idxPath = indexEntryPath(fileId);
      if (!idxPath || !existsSync(idxPath)) {
        return withCors(req, Response.json({ ok: false, error: "not_found" }, { status: 404 }));
      }
      let entry: any;
      try { entry = JSON.parse(readFileSync(idxPath, "utf-8")); } catch {
        return withCors(req, Response.json({ ok: false, error: "not_found" }, { status: 404 }));
      }
      if (!validateIndexEntry(entry) || entry.status === "pending") {
        return withCors(req, Response.json({ ok: false, error: "not_found" }, { status: 404 }));
      }
      if (!authorizeFileDownload(resolvePrincipal(req, { allowQueryToken: false }), normalizeEntry(entry), fileId)) {
        return withCors(req, Response.json({ ok: false, error: "not_found" }, { status: 404 }));
      }
      if (!entry.storage) {
        const res = Response.json({
          ok: true,
          mode: "hub",
          file_id: fileId,
          url: `/api/files/${fileId}`,
          name: entry.name || `${fileId}${entry.ext || ""}`,
          mime: entry.mime || "application/octet-stream",
          size: entry.size,
          ...(entry.sha256 ? { sha256: entry.sha256 } : {}),
        });
        res.headers.set("Cache-Control", "private, no-store");
        return withCors(req, res);
      }
      const directAuthCtx = resolveRequestAuth(req, { allowQueryToken: false });
      const resolved = resolveStorageDownload(
        entry.network_id,
        entry.storage,
        resolveCallerStorageRoute(req, url, directAuthCtx),
        { filename: entry.name || `${fileId}${entry.ext || ""}` },
      );
      if (!resolved.ok) {
        return withCors(req, Response.json({ ok: false, error: resolved.error, message: resolved.message }, { status: resolved.status }));
      }
      // Credentialed downloads (ModelScope) are streamed by the Hub; the token never leaves the server.
      if (resolved.provider === "modelscope" || Object.keys(resolved.headers ?? {}).length > 0) {
        const res = Response.json({
          ok: true,
          mode: "hub",
          file_id: fileId,
          url: `/api/files/${fileId}`,
          name: entry.name || `${fileId}${entry.ext || ""}`,
          mime: entry.mime || "application/octet-stream",
          size: entry.size,
          ...(entry.storage.sha256 ? { sha256: entry.storage.sha256 } : {}),
        });
        res.headers.set("Cache-Control", "private, no-store");
        return withCors(req, res);
      }
      const res = Response.json({
        ok: true,
        mode: "direct",
        provider: resolved.provider,
        file_id: fileId,
        url: resolved.url,
        ...(resolved.fallback_url ? { fallback_url: resolved.fallback_url } : {}),
        ...(resolved.route ? { route: resolved.route } : {}),
        proxy_url: `/api/files/${fileId}?proxy=1`,
        headers: resolved.headers,
        expires_in: resolved.expires_in,
        name: entry.name || `${fileId}${entry.ext || ""}`,
        mime: entry.mime || "application/octet-stream",
        size: entry.size,
        sha256: entry.storage.sha256 || "",
      });
      res.headers.set("Cache-Control", "private, no-store");
      res.headers.set("Pragma", "no-cache");
      return withCors(req, res);
    }

    const fileMatch = url.pathname.match(/^\/api\/files\/(.+)$/);
    if (fileMatch && (req.method === "GET" || req.method === "HEAD")) {
      // #501: file credentials must never travel in the URL. Query tokens
      // leak through browser history, access/proxy logs, copied links, and
      // Referer. SSE/EventSource compatibility keeps the global query-token
      // fallback for now; file GET/HEAD deliberately opt out here.
      const authErr = requireAuth(req, { allowQueryToken: false });
      if (authErr) return withCors(req, authErr);

      const fileId = decodeURIComponent(fileMatch[1]);
      if (!FILE_ID_REGEX.test(fileId)) {
        return withCors(req, Response.json({ ok: false, error: "bad_file_id" }, { status: 400 }));
      }

      const idxPath = indexEntryPath(fileId);
      if (!idxPath || !existsSync(idxPath)) {
        return withCors(req, Response.json({ ok: false, error: "not_found" }, { status: 404 }));
      }

      let entry: any;
      try { entry = JSON.parse(readFileSync(idxPath, "utf-8")); } catch {
        // #509 副指挥 66983a19: corrupted index must not leak "server
        // failed" signal — 404 with same shape as unknown file_id
        // (input refused at boundary, no enumeration).
        return withCors(req, Response.json({ ok: false, error: "not_found" }, { status: 404 }));
      }
      if (!validateIndexEntry(entry) || entry.status === "pending") {
        // #509 副指挥 66983a19: schema-invalid index (bucket "../etc",
        // missing fields, wrong types) or unfinalized pending upload is 404.
        return withCors(req, Response.json({ ok: false, error: "not_found" }, { status: 404 }));
      }

      // #495 ownership gate — placed AFTER file-exists so denied
      // callers cannot distinguish "you don't own this" from
      // "no such file". Both branches return the same 404 shape
      // for BOTH GET and HEAD (HEAD honours body-omission but the
      // status code and headers are the authoritative signal).
      if (!authorizeFileDownload(resolvePrincipal(req, { allowQueryToken: false }), normalizeEntry(entry), fileId)) {
        return withCors(req, Response.json({ ok: false, error: "not_found" }, { status: 404 }));
      }

      // Remote-stored file fallback:
      // - Normal OSS/S3: 302 redirect to short-lived presigned URL (0 Hub bytes).
      // - Explicit `?proxy=1` (client/node direct download failed!) OR private ModelScope:
      //   transparent authenticated stream proxy through Hub with automatic accelerate -> regional retry.
      if (entry.storage) {
        const fileAuthCtx = resolveRequestAuth(req, { allowQueryToken: false });
        const resolved = resolveStorageDownload(
          entry.network_id,
          entry.storage,
          resolveCallerStorageRoute(req, url, fileAuthCtx),
          { filename: entry.name || `${fileId}${entry.ext || ""}` },
        );
        if (!resolved.ok) {
          return withCors(req, Response.json({ ok: false, error: resolved.error, message: resolved.message }, { status: resolved.status }));
        }
        const safeFilename = (entry.name && /^[\x20-\x7e]+$/.test(entry.name))
          ? entry.name
          : `${fileId}${entry.ext || ""}`;
        const hasAuthHeaders = Object.keys(resolved.headers).length > 0;
        const forceProxy = url.searchParams.get("proxy") === "1" || url.searchParams.get("proxy") === "true";
        if (!hasAuthHeaders && !forceProxy) {
          if (req.method === "HEAD") {
            return new Response(null, {
              status: 200,
              headers: {
                ...corsHeaders(req),
                "Content-Type": "application/octet-stream",
                "Content-Length": String(entry.size),
                "Content-Disposition": `attachment; filename="${safeFilename.replace(/"/g, "")}"`,
                "X-Content-Type-Options": "nosniff",
                "Cache-Control": "private, no-store",
                "Accept-Ranges": "bytes",
              },
            });
          }
          return new Response(null, {
            status: 302,
            headers: {
              ...corsHeaders(req),
              Location: resolved.url,
              "Cache-Control": "private, no-store",
            },
          });
        }
        const rangeHeader = req.headers.get("Range");
        const upstreamHeaders: Record<string, string> = {
          ...resolved.headers,
          ...(rangeHeader ? { Range: rangeHeader } : {}),
        };
        const candidateUrls = resolved.fallback_url ? [resolved.url, resolved.fallback_url] : [resolved.url];
        let upstream: Response | null = null;
        let lastUpstreamStatus = 502;
        let lastUpstreamErr: any = null;
        for (let i = 0; i < candidateUrls.length; i++) {
          try {
            const attempt = await safeStorageFetch(candidateUrls[i], {
              method: req.method,
              headers: upstreamHeaders,
              signal: AbortSignal.timeout(60_000),
            });
            if (attempt.ok || attempt.status === 206) {
              upstream = attempt;
              break;
            }
            lastUpstreamStatus = attempt.status;
            await attempt.body?.cancel().catch(() => {});
            if (i + 1 < candidateUrls.length) continue;
          } catch (e: any) {
            if (e instanceof StorageSsrfError) {
              return withCors(req, Response.json(
                { ok: false, error: e.code, message: e.message },
                { status: 400 },
              ));
            }
            lastUpstreamErr = e;
            if (i + 1 < candidateUrls.length) continue;
          }
        }
        if (!upstream) {
          return withCors(req, Response.json(
            {
              ok: false,
              error: "storage_upstream_error",
              message: lastUpstreamErr
                ? `远程存储拉取失败：${lastUpstreamErr?.message || lastUpstreamErr}`
                : `远程存储返回 HTTP ${lastUpstreamStatus}`,
            },
            { status: !lastUpstreamErr && lastUpstreamStatus === 404 ? 404 : 502 },
          ));
        }
        const headers: Record<string, string> = {
          ...corsHeaders(req),
          "Content-Type": "application/octet-stream",
          "Content-Disposition": `attachment; filename="${safeFilename.replace(/"/g, "")}"`,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "private, no-store",
          "Accept-Ranges": "bytes",
        };
        const upstreamLen = upstream.headers.get("Content-Length");
        if (upstreamLen) headers["Content-Length"] = upstreamLen;
        else if (!rangeHeader) headers["Content-Length"] = String(entry.size);
        const upstreamRange = upstream.headers.get("Content-Range");
        if (upstreamRange) headers["Content-Range"] = upstreamRange;
        return new Response(req.method === "HEAD" ? null : upstream.body, {
          status: upstream.status,
          headers,
        });
      }

      // #509 defence-in-depth: pre-check date_bucket against BOTH
      // shape regex AND real-calendar semantics. A poisoned index (e.g.
      // "../etc", "2026-02-30", "2026-13-01") must return 404 not 500
      // — 500 says "server failed"; 404 says "input refused at boundary".
      // 副指挥 b1082017 / 66983a19 hard doors:
      //   • 稳定 404 非 500 for invalid/missing/poisoned date_bucket
      //   • 真日历语义校验, 不仅 regex 形状
      if (!isValidCalendarBucket(entry.date_bucket)) {
        return withCors(req, Response.json({ ok: false, error: "not_found" }, { status: 404 }));
      }

      let storage;
      try {
        // #509 fix: use the date_bucket recorded in the index at upload
        // time, NOT today's date. buildStoragePath computes today; that is
        // correct for new uploads only. Yesterday's file lives in
        // yesterday's bucket forever — read path must respect that.
        storage = pathForExistingBlob(entry.date_bucket, entry.file_id, entry.ext);
      } catch {
        // Defence-in-depth: unreachable given the pre-check above, but
        // keep as fallback. Return 404 not 500 to match the pre-check
        // shape — caller sees the same code for all invalid-bucket cases.
        return withCors(req, Response.json({ ok: false, error: "not_found" }, { status: 404 }));
      }
      if (!isPathInsideUploadsRoot(storage.absolutePath)) {
        // Defence: should be unreachable since buildStoragePath rejected
        // malformed inputs, but a poisoned index could try to fool us.
        return withCors(req, Response.json({ ok: false, error: "path_escape" }, { status: 500 }));
      }
      if (!existsSync(storage.absolutePath)) {
        return withCors(req, Response.json({ ok: false, error: "blob_missing" }, { status: 404 }));
      }

      // Defence: verify the on-disk size matches what the index claims
      // before serving — a tampered index could otherwise mislead the
      // caller about file integrity.
      const st = statSync(storage.absolutePath);
      if (st.size !== entry.size) {
        console.error("[/api/files] size mismatch:", { fileId, indexed: entry.size, onDisk: st.size });
        return withCors(req, Response.json({ ok: false, error: "size_mismatch" }, { status: 500 }));
      }

      const safeFilename = (entry.name && /^[\x20-\x7e]+$/.test(entry.name))
        ? entry.name
        : `${fileId}${entry.ext}`;
      const responseHeaders: Record<string, string> = {
        ...corsHeaders(req),
        "Content-Type": "application/octet-stream", // always opaque; nosniff prevents the client from re-deciding
        "Content-Length": String(entry.size),
        "Content-Disposition": `attachment; filename="${safeFilename.replace(/"/g, "")}"`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
        "Accept-Ranges": "bytes",
      };
      const range = parseSingleByteRange(req.headers.get("Range"), entry.size);
      if (range && !range.ok) {
        return new Response(null, {
          status: 416,
          headers: {
            ...responseHeaders,
            "Content-Length": "0",
            "Content-Range": `bytes */${entry.size}`,
          },
        });
      }
      if (range?.ok) {
        const headers = {
          ...responseHeaders,
          "Content-Length": String(range.length),
          "Content-Range": `bytes ${range.start}-${range.end}/${entry.size}`,
        };
        if (req.method === "HEAD") {
          return new Response(null, { status: 206, headers });
        }
        const blob = Bun.file(storage.absolutePath).slice(range.start, range.end + 1);
        return new Response(blob, { status: 206, headers });
      }
      // HEAD: return the same status and headers as GET, but no body,
      // per RFC 9110 §9.3.2. This ensures HEAD passes through the same
      // authorization helper — a cross-owner HEAD is 404 (same as GET),
      // not a fallback 200. Status/headers are the authoritative
      // signal; body omission is HTTP-standard for HEAD.
      if (req.method === "HEAD") {
        return new Response(null, { status: 200, headers: responseHeaders });
      }
      const blob = Bun.file(storage.absolutePath);
      return new Response(blob, { status: 200, headers: responseHeaders });
    }

    // ── REST: send task ──
    // Standalone routes keep old Hubs from silently dispatching unverified content.
    if (["/api/voice/control", "/api/voice/control/claim", "/api/voice/control/ack"].includes(url.pathname) && req.method === "POST") {
      const human = url.pathname === "/api/voice/control";
      if (!restAuth?.tokenId || (human ? !canSeeTaskStreams(restAuth, requestToken(req))
          : !restAuth.networkId || !requestToken(req).startsWith("ntok_"))) {
        return withCors(req, Response.json({ ok: false, error: "permission_denied" }, { status: 403 }));
      }
      return withCors(req, await voiceControl.handle(req, url.pathname, restAuth.tokenId));
    }
    const replaceQueue = url.pathname.match(/^\/api\/tasks\/([^/]+)\/queue\/(retry|transfer)$/);
    // A separate path prevents older Hubs ignoring the recipient binding.
    const voiceTask = url.pathname === "/api/voice/tasks";
    if ((url.pathname === "/api/task" || url.pathname === "/api/tasks" || voiceTask || replaceQueue) && req.method === "POST") {
      // #552 — every non-2xx below goes through reject() so it leaves one log line
      // (status, error, user, requested alias/network/client_request_id; never token/text).
      let raw: unknown;
      const reject = (res: Response) => logTaskRejection(res, restAuth?.username, raw);
      try {
        raw = await req.json();
      } catch {
        return reject(withCors(req, Response.json({ error: "invalid JSON" }, { status: 400 })));
      }
      let replacement: QueueReplacement | null = null;
      const changed = () => withCors(req, Response.json({ ok: false, error: "queue_changed" }, { status: 409 }));
      if (replaceQueue) {
        const actor = resolveRequestAuth(req, { allowQueryToken: false });
        const deny = () => withCors(req, Response.json({ ok: false, error: "queue_sender_only" }, { status: 403 }));
        if (!actor || !restAuth) return deny();
        let id: string;
        try { id = decodeURIComponent(replaceQueue[1]!); } catch { return changed(); }
        const params: any[] = [id];
        const sql = addAgentTimelineScope("SELECT * FROM tasks WHERE task_id=?1", params, restScope,
          { from: "from_name", to: "to_name", fromNodeId: "from_node_id", toNodeId: "to_node_id" });
        const source = db.get<QueueSource>(sql, ...params);
        if (!source || !source.network_id) return deny();
        const directSender = actor.networkId
          ? actor.networkId === source.network_id && !!source.from_node_id
            && nodeIdentity(actor.tokenId, actor.networkId)?.nodeId === source.from_node_id
          : !!actor.userId && !source.from_node_id && actor.username === source.from_name;
        const rootHumanDelegated = !directSender && !actor.networkId && !!actor.userId
          && isRootHumanOriginator(db, source, actor.username);
        if (!directSender && !rootHumanDelegated) return deny();
        replacement = prepareReplacement(source, raw, replaceQueue[2] === "transfer", { rootHumanDelegated });
        if (!replacement) return changed();
        raw = replacement.body;
      }
      const parsed = TaskSchema.safeParse(raw);
      if (!parsed.success) {
        return reject(withCors(req, Response.json({ error: "invalid input", details: parsed.error.format() }, { status: 400 })));
      }
      const body = parsed.data;
      const wantQueueFront = body.queue_mode === "front";
      if (wantQueueFront) {
        const token = requestToken(req);
        const humanUtok = Boolean(
          token.startsWith("utok_")
          && restAuth?.userId
          && !restAuth.networkId
          && !restAuth.isNodeChild
          && isHumanToken(restAuth.tokenId),
        );
        if (!humanUtok) {
          return reject(withCors(req, Response.json({
            ok: false,
            error: "permission_denied",
            message: "queue_mode=front requires a human user token",
          }, { status: 403 })));
        }
      }
      if (voiceTask) {
        if (!restAuth?.userId || restAuth.networkId || restAuth.isNodeChild || !isHumanToken(restAuth.tokenId) ||
            !requestToken(req)?.startsWith("utok_") || (body.from && body.from !== restAuth.username)) {
          return reject(userTokenRequired(req));
        }
        if (!body.network_id || typeof body.meta?.voice_target_id !== "string" || !body.meta.voice_target_id.trim() ||
            !/^dreq_[a-f0-9]{32}$/.test(clientRequestIdFromMeta(body.meta) ?? "") || body.force || body.attachments || body.parent_task_id ||
            (body.priority !== "normal" && body.priority !== "high") || body.task.length > 4000 || body.meta.source !== "dashboard-chat" ||
            Object.keys(body.meta).some(k => !["source", "client_request_id", "voice_target_id"].includes(k))) {
          return reject(withCors(req, Response.json({ ok: false, error: "voice_binding_required" }, { status: 400 })));
        }
      }
      // #6563 — Live voice-call tasks default to VIP `high` priority so they
      // jump ahead of pending `scheduler` / `normal` / `low` inbox traffic.
      const taskPriority = voiceTask ? "high" : body.priority;
      let taskNetId: string | null = null;
      if (restAuth?.networkId) {
        taskNetId = restAuth.networkId;
      } else if (body.network_id) {
        if (restAuth && !isAdmin && !restCallerNetworkRole(restAuth, body.network_id)) {
          return reject(withCors(req, Response.json({ ok: false, error: "access denied to requested network" }, { status: 403 })));
        }
        taskNetId = body.network_id;
      } else {
        taskNetId = restAuth
          ? resolveRestWriteNetworkId(restScope, restAuth, isAdmin)
          : null;
      }
      if (restAuth && !taskNetId) {
        return reject(withCors(req, Response.json({
          ok: false,
          error: "network_id_required",
          message: "network_id is required when the user token has zero or multiple network memberships",
        }, { status: 400 })));
      }
      if (body.alias.includes("@")) {
        if (voiceTask || replacement || !restAuth || restAuth.isNodeChild || !taskNetId ||
            !canRestWriteNetwork(restAuth, taskNetId, isAdmin) ||
            (!restAuth.networkId && (!canSeeTaskStreams(restAuth,requestToken(req)) ||
              isAgentRestricted(restAuth.userId,taskNetId) || !checkNetworkNotFrozen(db,taskNetId).ok))) {
          return reject(withCors(req, Response.json({ ok: false, error: "federation_denied" }, { status: 403 })));
        }
        const sent = restAuth.networkId
          ? await federatedSend(taskNetId, restAuth.tokenId, body)
          : await federatedSendHuman(taskNetId, {userId:restAuth.userId,username:restAuth.username}, body);
        const response = withCors(req, Response.json(sent, { status: typeof sent.status === "number" ? sent.status : 200 }));
        return sent.ok ? response : reject(response);
      }
      if (url.pathname === "/api/tasks") {
        return reject(withCors(req,Response.json({ok:false,error:"federated_target_required"},{status:400})));
      }
      // #1974 —— alias 不在请求的网络里、但在调用者**另一个**网络里(且唯一)⇒ 发到那儿去。
      // 客户端的 Agent 列表是跨网络的(/api/status?light=1 不带 network_id),发送却带着
      // 「登录时选的那一个网络」;多网络账号因此给别的网络里的 Agent 发消息一律 404
      // (tang → tang02,2026-10-21)。旧客户端不改也能立刻受益。
      // 找不到 / 多个网络同名 / 没权限 ⇒ 不动,保持原来的 404。
      if (!voiceTask && restAuth && taskNetId) {
        const canonicalAlias = resolveCanonicalAlias(taskNetId, body.alias).alias;
        const memberNets = getUserNetworkIds(restAuth.userId);
        const netsWithAlias = memberNets.filter(n => !!db.get(
          "SELECT 1 AS ok FROM sessions WHERE alias = ?1 AND network_id = ?2",
          [canonicalAlias, n],
        ));
        const alt = pickAliasNetwork({
          alias: canonicalAlias,
          requestedNetworkId: taskNetId,
          memberNetworkIds: memberNets,
          networksWithAlias: netsWithAlias,
          canWrite: (net) => canRestWriteNetwork(restAuth, net, isAdmin),
          canMessage: (net) => {
            if (isAgentRestricted(restAuth.userId, net)) {
              const row = db.get<{ node_id: string | null }>(
                "SELECT node_id FROM sessions WHERE alias = ?1 AND network_id = ?2",
                [canonicalAlias, net],
              );
              return canMessageAgent(restAuth.userId, net, { alias: canonicalAlias, nodeId: row?.node_id ?? null });
            }
            return true;
          },
        });
        if (alt) taskNetId = alt;
      }
      // 多用户 Agent 权限:受限成员只能给授权且 can_message 的 Agent 发;
      // 目标不存在 / 没授权 / 只读授权 → 同一个 403,不留 alias 探测差异。发件人固定为自己的用户名。
      if (replacement && taskNetId !== replacement.original.network_id) return changed();
      const restrictedSender = !!restAuth && !isAdmin && !restAuth.networkId && isAgentRestricted(restAuth.userId, taskNetId!);
      if (restrictedSender) {
        if (!canRestWriteNetworkAsHuman(restAuth, taskNetId, isAdmin)) {
          return reject(withCors(req, Response.json({ ok: false, error: "permission_denied" }, { status: 403 })));
        }
        const restrictedTarget = resolveCanonicalAlias(taskNetId, body.alias).alias;
        const restrictedSession = db.get<{ node_id: string | null }>("SELECT node_id FROM sessions WHERE alias = ?1 AND network_id = ?2", restrictedTarget, taskNetId);
        if (!restrictedSession || !canMessageAgent(restAuth!.userId, taskNetId, { alias: restrictedTarget, nodeId: restrictedSession.node_id })) {
          return reject(withCors(req, Response.json({ ok: false, error: "agent_not_granted", message: "this agent has not been granted to you; ask a network admin" }, { status: 403 })));
        }
        if (typeof body.from === "string" && body.from.trim() && body.from.trim() !== restAuth!.username) {
          return reject(withCors(req, Response.json({ ok: false, error: "from_session_identity_mismatch", message: "restricted members always send as their own username" }, { status: 403 })));
        }
        for (const raw of [(body as any).attachments, (body as any).meta?.attachments]) {
          if (restrictedMemberAttachmentsDenied(restAuth!.userId, restAuth!.username, taskNetId!, raw)) {
            return reject(withCors(req, Response.json({ ok: false, error: "attachment_not_accessible" }, { status: 403 })));
          }
        }
      } else if (!canRestWriteNetwork(restAuth, taskNetId, isAdmin)) {
        return reject(withCors(req, Response.json({ ok: false, error: "permission_denied" }, { status: 403 })));
      }
      const canonical = resolveCanonicalAlias(taskNetId, body.alias);
      const targetAlias = canonical.alias;
      const nodeDenied = restNodeDenied(req, restAuth, "POST /api/task", (id) => dispatchVerdict(id, {
        alias: targetAlias,
        nodeId: db.get<{ node_id: string | null }>("SELECT node_id FROM sessions WHERE alias = ?1 AND network_id = ?2", targetAlias, taskNetId)?.node_id ?? null,
      }));
      if (nodeDenied) return reject(nodeDenied);
      const target = resolveRestDeliveryTarget(targetAlias, taskNetId);
      if (target.state === "not_found") {
        return reject(withCors(req, Response.json({
          ok: false,
          error: "alias_not_found",
          message: target.message,
          alias: targetAlias,
          queued: false,
          ...(canonical.renamed ? { renamed_from: body.alias, renamed_to: targetAlias } : {}),
        }, { status: 404 })));
      }
      const inboxRefused = inboxDenied(taskNetId ?? null, { alias: targetAlias, nodeId: target.session?.node_id ?? null }, restInboxSender(req, restAuth), "POST /api/task");
      if (inboxRefused) return reject(withCors(req, Response.json(inboxRefused, { status: 403 })));
      // Identity binding, mirroring the MCP transport (tools.ts defaultFrom /
      // fromIdentityMismatchReply). Both transports resolve the same
      // api_tokens row through resolveToken, and auth.ts already documents the
      // invariant: "Network-bound node tokens are an identity boundary: they
      // must not spoof another node via from_session."
      //
      // MCP enforced it; this REST handler did not — it took `body.from`
      // verbatim, so any node could POST /api/task with another node's alias
      // and be recorded (and, once sender labels ship, *rendered in a human's
      // TUI*) as that node. Same table, same token, one transport hardened and
      // its sibling not.
      //
      // Human dispatches use the authenticated username on both transports.
      // The decision itself lives in rest-identity.ts as a pure function so the
      // shipped path and the tested path are the same code.
      const identity = resolveRestFromSession({
        token: requestToken(req),
        tokenName: restAuth?.tokenName,
        tokenId: restAuth?.tokenId,
        authenticatedUsername: restAuth?.username,
        requestedFrom: body.from,
      });
      if (!identity.ok) {
        return reject(withCors(req, Response.json({
          ok: false,
          error: identity.error,
          message: identity.message,
          token_alias: identity.tokenAlias,
          requested_from_session: identity.requestedFromSession,
        }, { status: 403 })));
      }
      const fromSession = identity.fromSession;
      const ttlSeconds = (body as any).ttl_seconds || 3600;
      const fromNodeId = restAuth && !requestToken(req).startsWith("ntok_")
        ? null
        : requestToken(req).startsWith("ntok_")
          ? (identity.nodeId ?? null)
          : resolveRestNodeIdForAlias(fromSession, taskNetId);
      const targetNodeId = target.session?.node_id ?? null;
      if (voiceTask && (taskNetId !== body.network_id || targetAlias !== body.alias || targetNodeId !== body.meta.voice_target_id)) {
        return reject(withCors(req, Response.json({ ok: false, error: "voice_target_changed" }, { status: 409 })));
      }
      const actualTo = restActualTo(target, taskNetId);
      if (replacement && (targetNodeId !== replacement.target || target.state !== "online" ||
          (!replacement.rootHumanDelegated && (fromNodeId !== replacement.original.from_node_id ||
            fromSession !== replacement.original.from_name)))) return changed();
      // #221 — fold top-level `attachments` into `meta.attachments` so
      // the REST and MCP send_task transports produce identical
      // tasks.meta_json shape downstream. Top-level wins over any
      // duplicate `meta.attachments` the client supplied. Validation
      // matches the MCP-side schema (max 20 entries, file_id regex,
      // size cap, etc.).
      const attachmentsResult = validateAttachments(
        (body as any).attachments ?? (body as any).meta?.attachments,
        { maxBytes: MAX_REMOTE_UPLOAD_BYTES },
      );
      if (!attachmentsResult.ok) {
        return reject(withCors(req, Response.json({ ok: false, error: "bad_attachments", message: attachmentsResult.error }, { status: 400 })));
      }
      const mergedMeta = attachmentsResult.attachments.length
        ? { ...((body as any).meta && typeof (body as any).meta === "object" ? (body as any).meta : {}), attachments: attachmentsResult.attachments }
        : (body as any).meta;
      const rawToken = requestToken(req);
      const authOrigin: TaskAuthOrigin = rawToken.startsWith("ntok_")
        ? "node"
        : restAuth
          ? "user"
          : "legacy";
      // #669 —— REST 这一侧只标「显式」，**绝不推断**（推断只存在于 MCP send_task）。
      // 但不标就会有一个偏差：REST 建的子任务全部落进「无标记」，
      // 而 MCP 建的显式子任务有标记 ⇒ 统计里 explicit 被系统性地压低。
      // 实测（2026-10-29）：近 90 分钟 3 条带 parent 的任务全部走 REST、全部无标记。
      // parent_source 已排除出幂等指纹（task-idempotency.ts），加上它不影响重放判定。
      const metaWithParent = body.parent_task_id
        ? { ...(mergedMeta && typeof mergedMeta === "object" ? mergedMeta : {}), parent_source: "explicit" }
        : mergedMeta;
      const targetOwnerRow = targetNodeId
        ? db.get<{ owner_user_id: string | null }>("SELECT owner_user_id FROM nodes WHERE node_id = ?1", [targetNodeId])
        : null;
      const senderIsNodeOwner =
        authOrigin === "user"
          && Boolean(restAuth?.userId)
          && Boolean(targetOwnerRow?.owner_user_id)
          && restAuth?.userId === targetOwnerRow?.owner_user_id;
      const baseMetaJson = normalizeMetaJson(stampTaskAuthOrigin(metaWithParent, authOrigin, { senderIsNodeOwner }));
      const metaJson = voiceTask && authOrigin === "user" && baseMetaJson
        ? normalizeMetaJson({ ...JSON.parse(baseMetaJson), voice_call: true })
        : baseMetaJson;

      // Client-request-id idempotency, mirroring the MCP `send_task` tool
      // (tools.ts). The app/Dashboard mint one `meta.client_request_id` per
      // message bubble and reuse it only to retry that bubble, so:
      //   - the task id is derived from (network, from, request id): a retry
      //     after a lost response finds the row it already wrote and gets the
      //     same task id back (200, idempotent_replay) — across restarts too;
      //   - the same id with a different payload fails closed (409);
      //   - a NEW id is a new message even when the text is identical, so it
      //     must not hit the #212 content-hash window below (that silently
      //     dropped a user's second 「好」 while the app showed it delivered).
      const clientRequestId = clientRequestIdFromMeta(mergedMeta);
      const id = clientRequestId
        ? idempotentTaskId(taskNetId ?? null, fromSession, clientRequestId)
        : crypto.randomUUID();
      if (clientRequestId) {
        const existing = db.get<StoredIdempotentTask & { to_node_id: string | null }>(
          "SELECT task_id, from_name, to_node_id, to_name, priority, content, network_id, meta_json, status FROM tasks WHERE task_id = ?1",
          [id],
        );
        if (existing) {
          if (replacement && existing.to_node_id !== replacement.target) return changed();
          if (!idempotentTaskMatches(existing, {
            fromName: fromSession, toName: targetAlias, priority: taskPriority, content: body.task,
            networkId: taskNetId ?? null, metaJson,
          })) {
            console.log(`[/api/task] ${fromSession} → ${targetAlias}: REJECTED idempotency_conflict (key=request_id, task=${existing.task_id.slice(0, 13)})`);
            return withCors(req, Response.json({
              ok: false,
              error: "idempotency_conflict",
              message: "client_request_id was already used with a different task payload",
            }, { status: 409 }));
          }
          console.log(`[/api/task] ${fromSession} → ${targetAlias}: REPLAY (key=request_id, task=${existing.task_id.slice(0, 13)})`);
          return withCors(req, Response.json({
            ok: true,
            task_id: existing.task_id,
            message_id: existing.task_id,
            task_status: existing.status,
            idempotent_replay: true,
            actual_to: {
              alias: existing.to_name,
              to_node_id: existing.to_node_id ?? null,
              network_id: existing.network_id ?? null,
            },
          }));
        }
      }

      // #212 dedup guardrail. Mirrors the MCP `send_task` tool: same
      // (from_session, target_alias, task) within COMMHUB_SEND_DEDUP_WINDOW_MS
      // is rejected with a structured `duplicate_send` error so dashboard
      // dispatch buttons and scripted REST callers get the same guarantee
      // as agent-driven MCP traffic. Sends carrying a client_request_id are
      // keyed on that id instead of the content (send_dedup.ts header).
      const dedupScope = { requestId: clientRequestId, networkId: taskNetId ?? null };
      const dedup = sharedSendDedup.check(fromSession, targetAlias, body.task, undefined, dedupScope);
      if (dedup.duplicate) {
        const payload = buildDuplicateSendPayload({
          from: fromSession,
          to: targetAlias,
          ageMs: dedup.ageMs,
          windowMs: sharedSendDedup.windowMs,
        });
        console.log(`[/api/task] ${fromSession} → ${targetAlias}: DROPPED duplicate (key=${dedup.kind}, age=${dedup.ageMs}ms, window=${sharedSendDedup.windowMs}ms)`);
        return withCors(req, Response.json(payload, { status: 429 }));
      }

      // RFC-027 §2.3 inbox-enqueue lifecycle guard (PR1.2a REST site
      // 1/2 — paired with the 6 MCP sites guarded in tools.ts at PR1.1).
      // Dashboard's "Dispatch" button hits this endpoint, so without
      // the guard a stopping/stopped/deleting node still got tasks
      // routed through REST. Returns 409 with the same structured
      // payload the MCP handlers use.
      {
        const lc = assertNodeActive(targetAlias, taskNetId ?? null);
        if (!lc.ok) {
          return reject(withCors(req, Response.json(lc, { status: 409 })));
        }
      }
      // #460 — refuse dispatch to a node whose fresh health says a layer is down (409, same as the
      // lifecycle guard above). Unknown / stale health = allowed: old nodes keep working.
      {
        const hg = assertNodeHealthy(targetAlias, taskNetId ?? null, { force: body.force === true, forceAllowed: !restAuth?.networkId });
        if (!hg.ok) return reject(withCors(req, Response.json(hg, { status: 409 })));
      }
      // #3271 —— 与 MCP send_task 同一道闸（**两个派单面必须同形**，否则修了一个、另一个照旧）。
      // 拒绝体与 MCP 路径逐字相同，只是走 409（REST 既有语义）。
      {
        const gate = neverConsumeGate({
          alias: targetAlias,
          counters: neverConsumedExpiryCounters(),
          force: body.force === true,
          forceAllowed: !restAuth?.networkId,
          // #3271 —— 与 MCP 面同一份持久证据。
          persistent: persistentNeverConsumedExpiries(db, targetAlias, taskNetId ?? null),
        });
        if (!gate.ok) return reject(withCors(req, Response.json(gate, { status: 409 })));
      }
      // #500 step 2 — what is already queued on the target, read BEFORE this task is written (advice only, never blocks).
      const queueInfo = dispatchQueueInfo(targetAlias, taskNetId, target.session?.status, ttlSeconds);
      // Mirror send_task MCP: write inbox + tasks rows + #6952 daily task quota in a single
      // transaction so any failure or replacement race (sent=false) rolls back quota atomically.
      let initialFrontRank: number | null = null;
      let sent = false;
      try {
        sent = db.transaction(() => {
          if (replacement && !takeReplacement(replacement)) return false;
          if (taskNetId && isTenantQuotasEnabled()) {
            const taskQuota = consumeDailyTaskQuotaInTx(db, { networkId: taskNetId });
            if (!taskQuota.ok) throw new TenantQuotaError(publicQuotaErrorBody(taskQuota), taskQuota);
          }
          initialFrontRank = wantQueueFront
            ? nextFrontRankForTarget(db, targetAlias, taskNetId ?? null)
            : null;
          db.run(
            `INSERT INTO inbox (id, task_id, session_name, node_id, type, priority, content, from_session, requires_response, network_id, meta_json, front_rank)
             VALUES (?1, ?1, ?2, ?3, 'task', ?4, ?5, ?6, 'reply', ?7, ?8, ?9)`,
            [id, targetAlias, targetNodeId, taskPriority, body.task, fromSession, taskNetId, metaJson, initialFrontRank]
          );
          db.run(
            `INSERT INTO tasks (task_id, from_node_id, from_name, to_node_id, to_name, priority, status, content, requires_response, created_at, delivered_at, expires_at, network_id, parent_task_id, meta_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'delivered', ?7, 'reply', datetime('now'), datetime('now'), datetime('now', ?8), ?9, ?10, ?11)`,
            [id, fromNodeId, fromSession, targetNodeId, targetAlias, taskPriority, body.task, `+${ttlSeconds} seconds`, taskNetId, body.parent_task_id ?? null, metaJson]
          );
          // Touch session row so the dashboard reflects "task in flight"
          // immediately, without waiting for the agent's report_status to
          // arrive. Updating both `task` and `updated_at` is enough — we
          // leave `status` to the agent (idle → working → idle).
          const touchParams: any[] = [sessionTaskPreview(body.task), targetAlias];
          let touchSql = `UPDATE sessions SET task = ${sessionTaskOnDispatch("?1")}, updated_at = datetime('now') WHERE alias = ?2`;
          if (taskNetId) { touchSql += " AND network_id = ?3"; touchParams.push(taskNetId); }
          db.run(touchSql, touchParams);
          if (replacement) {
            // Do not extend an existing hard deadline, even on a slow dispatch.
            db.run("UPDATE tasks SET expires_at=?1 WHERE task_id=?2 AND expires_at > ?1", [replacement.original.expires_at, id]);
          }
          return true;
        });
      } catch (err) {
        if (err instanceof TenantQuotaError) {
          if (err.quotaResult) recordTenantQuotaDenial(err.quotaResult);
          return reject(withCors(req, Response.json(err.body, { status: 403 })));
        }
        throw err;
      }
      if (!sent) return changed();
      if (taskNetId && isTenantQuotasEnabled()) cloudTenantRateMonitor.recordWrite(taskNetId);
      if (replacement?.closed) {
        const t = replacement.original;
        pushTaskStageEvent({ networkId: t.network_id, taskId: t.task_id, from: t.from_name,
          to: t.to_name, status: "failed", queue: replacement.closed });
      }
      // SSE push: 秒达
      if (target.state === "online") {
        pushInboxEvent(targetAlias, { type: "new_task", priority: taskPriority, from: fromSession, ...(canonical.renamed ? { renamed_from: body.alias } : {}) }, taskNetId);
      }
      // #461 network observer summary — unconditional (the task row
      // exists even when the target is offline/queued), metadata only.
      const requestAttachmentCount = attachmentsResult.attachments.length;
      pushNetworkObserverEvent(taskNetId, {
        type: "new_task",
        task_id: id,
        from: fromSession,
        to: targetAlias,
        status: target.state === "online" ? "delivered" : "queued",
        priority: taskPriority,
        request_attachment_count: requestAttachmentCount,
        ...(requestAttachmentCount > 0 ? { attachment_source: "request" as const } : {}),
      });
      // #212 — stamp the dedup index only after the inbox/tasks insert
      // succeeds. Mirrors the MCP `send_task` path so a failed write
      // never shadows a legitimate retry.
      sharedSendDedup.record(fromSession, targetAlias, body.task, undefined, dedupScope);
      const canControl = voiceTask && senderIsNodeOwner && !!restAuth?.tokenId && !!targetNodeId && !!taskNetId &&
        voiceControl.bind({ taskId: id, net: taskNetId, node: targetNodeId, alias: targetAlias, token: restAuth.tokenId, user: restAuth.userId });
      if (target.state === "offline") {
        return withCors(req, Response.json({
          ok: false,
          error: "alias_offline",
          message: target.message,
          alias: targetAlias,
          queued: true,
          task_id: id,
          message_id: id,
          session_status: target.session.status ?? "offline",
          ...(canControl ? { voice_control_v1: true } : {}),
          ...(initialFrontRank !== null ? { queue_position: "front" as const } : {}),
          actual_to: actualTo,
          ...(canonical.renamed ? { renamed_from: body.alias, renamed_to: targetAlias } : {}),
          ...(queueInfo ?? {}),
        }, { status: 202 }));
      }
      return withCors(req, Response.json({
        ok: true,
        task_id: id,
        message_id: id,
        ...(canControl ? { voice_control_v1: true } : {}),
        ...(initialFrontRank !== null ? { queue_position: "front" as const } : {}),
        actual_to: actualTo,
        ...(canonical.renamed ? { renamed_from: body.alias, renamed_to: targetAlias } : {}),
        ...(queueInfo ?? {}),
      }));
    }

    // ── REST: unified human command entry (#6919 / parent #6893) ──
    if (url.pathname === "/api/command" && req.method === "POST") {
      let raw: unknown;
      try { raw = await req.json(); }
      catch { return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400, headers: { "Cache-Control": "private, no-store" } })); }
      const rawToken = requestToken(req, { allowQueryToken: false });
      const result = handleCommandEntry({
        rawBody: raw,
        rawToken,
        restAuth,
        isAdmin,
        isHumanToken: Boolean(restAuth?.tokenId && isHumanToken(restAuth.tokenId)),
        callerNetworkRole: (netId) => restAuth ? restCallerNetworkRole(restAuth, netId) : null,
        canWriteAsHuman: (netId) => canRestWriteNetworkAsHuman(restAuth, netId, isAdmin),
        resolveTarget: (alias, netId) => {
          const canonical = resolveCanonicalAlias(netId, alias);
          return { canonicalAlias: canonical.alias, renamed: canonical.renamed, target: resolveRestDeliveryTarget(canonical.alias, netId) };
        },
        checkInboxDenied: (netId, ref) => inboxDenied(netId, ref, restInboxSender(req, restAuth), "POST /api/command"),
        checkNodeGuards: (alias, netId) => {
          const lc = assertNodeActive(alias, netId);
          if (!lc.ok) return lc;
          const hg = assertNodeHealthy(alias, netId, { force: false, forceAllowed: false });
          if (!hg.ok) return hg;
          const gate = neverConsumeGate({ alias, counters: neverConsumedExpiryCounters(), force: false, forceAllowed: false, persistent: persistentNeverConsumedExpiries(db, alias, netId) });
          return gate.ok ? null : gate;
        },
        getQueueInfo: (alias, netId, status, ttlSeconds) => dispatchQueueInfo(alias, netId, status, ttlSeconds),
        checkDedup: (from, to, text, scope) => {
          const d = sharedSendDedup.check(from, to, text, undefined, scope);
          return d.duplicate ? { duplicate: true, payload: buildDuplicateSendPayload({ from, to, ageMs: d.ageMs, windowMs: sharedSendDedup.windowMs }) } : { duplicate: false };
        },
        recordDedup: (from, to, text, scope) => sharedSendDedup.record(from, to, text, undefined, scope),
        onDispatched: (evt) => {
          if (evt.online) pushInboxEvent(evt.toAlias, { type: "new_task", priority: "high", from: evt.from, ...(evt.renamedFrom ? { renamed_from: evt.renamedFrom } : {}) }, evt.networkId);
          pushNetworkObserverEvent(evt.networkId, { type: "new_task", task_id: evt.taskId, from: evt.from, to: evt.toAlias, status: evt.online ? "delivered" : "queued", priority: "high", request_attachment_count: 0 });
        },
      });
      return withCors(req, Response.json(result.body, { status: result.status, headers: { "Cache-Control": "private, no-store" } }));
    }

    // ── REST: broadcast ──
    if (url.pathname === "/api/broadcast" && req.method === "POST") {
      let raw: unknown;
      try {
        raw = await req.json();
      } catch {
        return withCors(req, Response.json({ error: "invalid JSON" }, { status: 400 }));
      }
      const parsed = BroadcastSchema.safeParse(raw);
      if (!parsed.success) {
        return withCors(req, Response.json({ error: "invalid input", details: parsed.error.format() }, { status: 400 }));
      }
      const body = parsed.data;
      if (restAuth && !restScope.networkId && !isAdmin) {
        return withCors(req, Response.json({ ok: false, error: "network_id required for user token when broadcasting" }, { status: 400 }));
      }
      if (!canRestWriteNetwork(restAuth, restScope.networkId, isAdmin)) {
        return withCors(req, Response.json({ ok: false, error: "permission_denied" }, { status: 403 }));
      }
      const broadcastDenied = restNodeDenied(req, restAuth, "POST /api/broadcast", broadcastVerdict);
      if (broadcastDenied) return broadcastDenied;
      let sql = "SELECT alias, node_id, network_id FROM sessions WHERE alias IS NOT NULL";
      const params: any[] = [];
      sql = addNetworkScope(sql, params, restScope);
      if (body.filter_server) { sql += " AND server = ?"; params.push(body.filter_server); }
      if (body.filter_status) { sql += " AND status = ?"; params.push(body.filter_status); }
      const allTargets = db.all<{ alias: string; node_id: string | null; network_id: string | null }>(sql, ...params);
      const { allowed: targets, skipped: inboxSkipped } = filterBroadcastByInbox(allTargets, restScope.networkId ?? null, restInboxSender(req, restAuth), "POST /api/broadcast");
      // #2721 —— 与 MCP broadcast 同一条分批路径（reason 见 broadcast-fanout.ts 顶部）。
      const { ids } = await enqueueBroadcast(targets, body.message, "api", null, {
        // RFC-027 §2.3 inbox-enqueue lifecycle guard (PR1.2a REST site 2/2).
        isActive: (alias, netId) => assertNodeActive(alias, netId).ok,
        notify: (alias, netId) => pushInboxEvent(alias, { type: "broadcast" }, netId),
      });
      return withCors(req, Response.json({ ok: true, recipients: ids.length, message_ids: ids, ...(inboxSkipped.length ? { inbox_skipped: inboxSkipped } : {}) }));
    }

    // ── REST: tmux capture-pane ──
    const tmuxCapture = url.pathname.match(/^\/api\/tmux\/([a-zA-Z0-9_-]+)$/);
    if (tmuxCapture && req.method === "GET") {
      const tmuxErr = requireTmuxAccess(req, server);
      if (tmuxErr) return withCors(req, tmuxErr);
      const name = tmuxCapture[1];
      const lines = Number(url.searchParams.get("lines")) || 30;
      try {
        const proc = Bun.spawn(["tmux", "capture-pane", "-t", name, "-p"], {
          stdout: "pipe", stderr: "pipe",
        });
        const text = await new Response(proc.stdout).text();
        const err = await new Response(proc.stderr).text();
        const code = await proc.exited;
        if (code !== 0) {
          return withCors(req, Response.json({ ok: false, error: err.trim() || `exit ${code}` }, { status: 400 }));
        }
        const trimmed = text.split("\n").slice(-lines).join("\n");
        return withCors(req, Response.json({ ok: true, tmux_name: name, lines: lines, output: trimmed }));
      } catch (e) {
        return withCors(req, Response.json({ ok: false, error: (e as Error).message }, { status: 500 }));
      }
    }

    // ── REST: tmux send-keys ──
    const tmuxSend = url.pathname.match(/^\/api\/tmux\/([a-zA-Z0-9_-]+)\/send$/);
    if (tmuxSend && req.method === "POST") {
      const tmuxErr = requireTmuxAccess(req, server);
      if (tmuxErr) return withCors(req, tmuxErr);
      const name = tmuxSend[1];
      let body: { text?: string; enter?: boolean };
      try { body = await req.json(); } catch {
        return withCors(req, Response.json({ error: "invalid JSON" }, { status: 400 }));
      }
      if (!body.text || typeof body.text !== "string") {
        return withCors(req, Response.json({ error: "text is required" }, { status: 400 }));
      }
      const args = ["tmux", "send-keys", "-t", name, body.text];
      if (body.enter !== false) args.push("Enter");
      try {
        const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
        const err = await new Response(proc.stderr).text();
        const code = await proc.exited;
        if (code !== 0) {
          return withCors(req, Response.json({ ok: false, error: err.trim() || `exit ${code}` }, { status: 400 }));
        }
        return withCors(req, Response.json({ ok: true, sent: body.text }));
      } catch (e) {
        return withCors(req, Response.json({ ok: false, error: (e as Error).message }, { status: 500 }));
      }
    }

    // #1828 —— 用户名与某个节点 alias 撞名时,inbox 里 session_name=用户名 的行属于那个节点,
    //    不能当成用户的未读、也不能替它 ack。只看当前 REST scope 内的节点。
    const userInboxAliasCollides = (username: string, scope: RestNetworkScope): boolean => {
      const p: any[] = [username];
      let q = "SELECT 1 AS hit FROM nodes WHERE alias = ?1";
      // 撞名检测要看见网络里**所有**节点(受限成员看不见的也算),否则撞名的节点待办会被当成用户未读。
      q = addHumanNetworkScope(q, p, scope);
      return !!db.get<{ hit: number }>(q + " LIMIT 1", ...p);
    };

    // ── REST: per-user desktop inbox (#1459 ① P3) ──
    // 🔴 只在 ?scope=user 时走这条；下面按 alias 寻址的既有分支一行未动
    //    （dashboard 依赖那条 inbox 查询）。
    if (url.pathname === "/api/messages" && url.searchParams.get("scope") === "user") {
      // 🔴 收件人取自**鉴权上下文**，不接受 query 指定 —— 否则任何人都能
      //    ?user_id=<别人> 读走别人的私信。
      const callerUserId = restAuth?.userId ?? null;
      if (!callerUserId) {
        return withCors(req, Response.json({ ok: false, error: "auth_required" }, { status: 401 }));
      }
      const limit = Math.min(Number(url.searchParams.get("limit")) || 100, 500);
      const unackedOnly = url.searchParams.get("unacked") === "1";

      const params: any[] = [callerUserId];
      let sql = `SELECT message_id, network_id, user_id, from_session, kind, title, content, severity,
                        meta_json, acked, created_at, acked_at
                 FROM user_inbox WHERE user_id = ?1`;
      if (unackedOnly) sql += " AND acked = 0";
      // 复用 alias 分支同一个 scope 助手：新读路径漏 scope 是已被审计证实的真风险。
      sql = addHumanNetworkScope(sql, params, restScope);
      sql += ` ORDER BY created_at DESC LIMIT ?${params.length + 1}`;
      params.push(limit);
      const rows = db.all<any>(sql, ...params);

      // 未读数与列表用同一个 user_id + 同一个 scope 助手算，避免两处口径漂开。
      const countParams: any[] = [callerUserId];
      let countSql = "SELECT COUNT(*) AS cnt FROM user_inbox WHERE user_id = ?1 AND acked = 0";
      countSql = addHumanNetworkScope(countSql, countParams, restScope);
      const unread = db.get<{ cnt: number }>(countSql, ...countParams)?.cnt ?? 0;

      // #1828 —— 按 agent 分的未读:user_inbox(agent 主动发给用户)+ inbox 里发给**这个用户名**的
      //    reply/task/message 行(agent 对用户任务的回复;acked 从来没人置 1,见 app#260)。
      //    `unread`/`pending_count` 口径不动(只算 user_inbox,qa-hub-14 钉着);两表之和另给 `unread_total`。
      //    🔴 用户名恰好也是某个节点 alias 时,inbox 里那些行是节点的待办,不是用户的 —— 跳过 inbox 半边。
      const byAgent: Record<string, number> = {};
      const addByAgent = (agentRows: Array<{ agent: string | null; n: number }>) => {
        for (const r of agentRows) byAgent[r.agent || "hub"] = (byAgent[r.agent || "hub"] ?? 0) + Number(r.n ?? 0);
      };
      const uiAgentParams: any[] = [callerUserId];
      // 人与人私信(kind=human_dm)的 from_session 是发信人的用户名,不是 Agent —— 不进按 Agent 的未读,
      // 否则客户端会把发私信的人画成一个幽灵 Agent。私信未读走 /api/dm/threads。
      let uiAgentSql = "SELECT from_session AS agent, COUNT(*) AS n FROM user_inbox WHERE user_id = ?1 AND acked = 0 AND kind != 'human_dm'";
      uiAgentSql = addHumanNetworkScope(uiAgentSql, uiAgentParams, restScope);
      addByAgent(db.all<{ agent: string | null; n: number }>(uiAgentSql + " GROUP BY from_session", ...uiAgentParams));
      const callerUsername = restAuth?.username ?? "";
      if (callerUsername && !userInboxAliasCollides(callerUsername, restScope)) {
        const ibParams: any[] = [callerUsername];
        let ibSql = "SELECT from_session AS agent, COUNT(*) AS n FROM inbox WHERE session_name = ?1 AND acked = 0 AND type IN ('reply', 'task', 'message')";
        ibSql = addHumanNetworkScope(ibSql, ibParams, restScope);
        addByAgent(db.all<{ agent: string | null; n: number }>(ibSql + " GROUP BY from_session", ...ibParams));
      }
      const unreadTotal = Object.values(byAgent).reduce((a, b) => a + b, 0);

      // 🔴 redact-at-read：写入方是 agent，不受信任。存储侧已做跨主机路径脱敏，
      //    这一层单独防"有人把凭据塞进正文/标题/meta"。
      const messages = rows.map(redactMessageRow);

      return withCors(req, conditionalJson(req, {
        ok: true,
        messages,
        unread,
        // 同一个数的两个名字：`unread` 给角标读，`pending_count` 与 alias 分支
        // 的字段名保持一致。**一处计算**，不是两处实现。
        pending_count: unread,
        unread_by_agent: byAgent,
        unread_total: unreadTotal,
      }, { cache: false }));
    }

    // ── REST: recent messages (for Dashboard communication graph) ──
    if (url.pathname === "/api/messages") {
      const limit = Math.min(Number(url.searchParams.get("limit")) || 100, 500);
      const since = url.searchParams.get("since") ?? new Date(Date.now() - 3600000).toISOString().replace("T", " ").slice(0, 19);
      const alias = url.searchParams.get("alias")?.trim() || null;
      const rows = queryRecentInboxMessages(restScope, { since, alias, limit });
      if (url.searchParams.get("include_usage_refs") === "1" && restScope.networkId && rows.some(r => r.type === "reply")) {
        const token = requestToken(req, { allowQueryToken: false });
        const resolved = token ? resolveToken(token) : null;
        if (resolved && !isNodeCredential(resolved)) {
          const { allowedNodeIds } = resolveTokenUsageScope(restScope.networkId, resolved, restScope, isAdmin);
          attachReplyUsageReferences(rows, restScope, restScope.networkId, allowedNodeIds);
        }
      }
      const pendingCount = alias ? countPendingInboxMessages(restScope, alias) : undefined;

      // 2026-11-23 —— App 聊天页每 5s 轮询这条；加内容哈希 ETag（状态/正文/acked 变则 ETag 变），
      // 客户端带 If-None-Match 时没变就 304（零正文、零 gzip）。
      return withCors(req, conditionalJson(req, { ok: true, messages: rows, ...(alias ? { pending_count: pendingCount ?? 0 } : {}) }, { cache: false }));
    }

    // ── REST: ack per-user desktop messages (#1459 ① P3) ──
    if (url.pathname === "/api/messages/ack" && req.method === "POST") {
      const callerUserId = restAuth?.userId ?? null;
      if (!callerUserId) {
        return withCors(req, Response.json({ ok: false, error: "auth_required" }, { status: 401 }));
      }
      let body: any = null;
      try { body = await req.json(); } catch { /* 下面按缺参处理 */ }
      const ids: string[] = Array.isArray(body?.message_ids)
        ? body.message_ids.filter((x: unknown) => typeof x === "string" && x.length > 0)
        : (typeof body?.message_id === "string" && body.message_id ? [body.message_id] : []);
      // #1909 —— 按 agent 整体 ack:`{ agent: "<alias>" }`。角标的分母是 `unread_by_agent`,
      //    它数的是**全部**未 ack 行,而客户端一页只看得到最近 200/300 条 ⇒ 老行永远 ack 不到,
      //    红点永远清不掉(生产 admin:user_inbox 522 + inbox 5660 行)。这一形态把调用者
      //    收到的、来自该 agent 的两张表全部标已读;同样只动自己的行。
      const agentRaw = typeof body?.agent === "string" ? body.agent.trim() : "";
      if (agentRaw && ids.length > 0) {
        return withCors(req, Response.json({ ok: false, error: "ambiguous_ack" }, { status: 400 }));
      }
      if (agentRaw) {
        const uiParams: any[] = [callerUserId, agentRaw];
        let uiSql = `UPDATE user_inbox SET acked = 1, acked_at = datetime('now')
                     WHERE user_id = ?1 AND from_session = ?2 AND acked = 0`;
        uiSql = addHumanNetworkScope(uiSql, uiParams, restScope);
        const uiAcked = db.run(uiSql, uiParams).changes ?? 0;
        let agentInboxAcked = 0;
        const agentCallerUsername = restAuth?.username ?? "";
        if (agentCallerUsername && !userInboxAliasCollides(agentCallerUsername, restScope)) {
          const ibAgentParams: any[] = [agentCallerUsername, agentRaw];
          let ibAgentSql = `UPDATE inbox SET acked = 1
                            WHERE session_name = ?1 AND from_session = ?2 AND acked = 0 AND type IN ('reply', 'task', 'message')`;
          ibAgentSql = addHumanNetworkScope(ibAgentSql, ibAgentParams, restScope);
          agentInboxAcked = db.run(ibAgentSql, ibAgentParams).changes ?? 0;
        }
        return withCors(req, Response.json({
          ok: true, scope: "agent", agent: agentRaw,
          acked: uiAcked + agentInboxAcked, acked_user_inbox: uiAcked, acked_inbox: agentInboxAcked,
        }));
      }
      if (ids.length === 0) {
        return withCors(req, Response.json({ ok: false, error: "message_id_required" }, { status: 400 }));
      }
      if (ids.length > 500) {
        return withCors(req, Response.json({ ok: false, error: "too_many_ids", limit: 500 }, { status: 400 }));
      }
      // 🔴 `AND user_id = <ctx>`：只能 ack 自己的。别人的 message_id 传进来
      //    也匹配不到行，所以既不会改到别人的状态，也不会因此泄漏它是否存在。
      const params: any[] = [callerUserId, ...ids];
      const placeholders = ids.map((_, i) => `?${i + 2}`).join(", ");
      let sql = `UPDATE user_inbox SET acked = 1, acked_at = datetime('now')
                 WHERE user_id = ?1 AND message_id IN (${placeholders}) AND acked = 0`;
      sql = addHumanNetworkScope(sql, params, restScope);
      const res = db.run(sql, params);
      // #1828 —— 同一批 id 也可能是 inbox 里发给这个用户名的 reply/task/message 行(agent 回复);
      //    用户看过就 ack 掉。只动 session_name = 调用者用户名 的行,别人的 id 匹配不到;
      //    用户名与节点 alias 撞名时跳过(那是节点的待办)。
      let inboxAcked = 0;
      const callerUsername = restAuth?.username ?? "";
      if (callerUsername && !userInboxAliasCollides(callerUsername, restScope)) {
        const ibParams: any[] = [callerUsername, ...ids];
        let ibSql = `UPDATE inbox SET acked = 1
                     WHERE session_name = ?1 AND id IN (${placeholders}) AND acked = 0 AND type IN ('reply', 'task', 'message')`;
        ibSql = addHumanNetworkScope(ibSql, ibParams, restScope);
        inboxAcked = db.run(ibSql, ibParams).changes ?? 0;
      }
      return withCors(req, Response.json({ ok: true, scope: "ids", acked: (res.changes ?? 0) + inboxAcked, acked_user_inbox: res.changes ?? 0, acked_inbox: inboxAcked }));
    }

    // ── REST: stats summary ──
    if (url.pathname === "/api/stats") {
      const taskStatsParams: any[] = [];
      let taskStatsSql = "SELECT status, COUNT(*) as count FROM tasks WHERE 1=1";
      taskStatsSql = addNetworkScope(taskStatsSql, taskStatsParams, restScope);
      taskStatsSql += " GROUP BY status";
      const taskStats = db.all<any>(taskStatsSql, ...taskStatsParams);

      const sessionStatsParams: any[] = [];
      let sessionStatsSql = "SELECT status, COUNT(*) as count FROM sessions WHERE 1=1";
      sessionStatsSql = addNetworkScope(sessionStatsSql, sessionStatsParams, restScope);
      sessionStatsSql += " GROUP BY status";
      const sessionStats = db.all<any>(sessionStatsSql, ...sessionStatsParams);

      const totalTasksParams: any[] = [];
      let totalTasksSql = "SELECT COUNT(*) as cnt FROM tasks WHERE 1=1";
      totalTasksSql = addNetworkScope(totalTasksSql, totalTasksParams, restScope);
      const totalTasks = db.get<{ cnt: number }>(totalTasksSql, ...totalTasksParams);

      const totalNodesParams: any[] = [];
      let totalNodesSql = "SELECT COUNT(*) as cnt FROM nodes WHERE 1=1";
      totalNodesSql = addNetworkScope(totalNodesSql, totalNodesParams, restScope);
      const totalNodes = db.get<{ cnt: number }>(totalNodesSql, ...totalNodesParams);

      const recentTasksParams: any[] = [];
      let recentTasksSql = "SELECT task_id, from_name, to_name, status, created_at FROM tasks WHERE 1=1";
      recentTasksSql = addNetworkScope(recentTasksSql, recentTasksParams, restScope);
      recentTasksSql += " ORDER BY created_at DESC LIMIT 5";
      const recentTasks = db.all<any>(recentTasksSql, ...recentTasksParams);
      return withCors(req, Response.json({
        ok: true,
        network_id: restScope.networkId || null,
        tasks: { total: totalTasks?.cnt || 0, by_status: taskStats },
        sessions: { by_status: sessionStats },
        nodes: { total: totalNodes?.cnt || 0 },
        recent_tasks: recentTasks,
      }));
    }

    // ── REST: server log tail (in-memory ring buffer, last LOG_RING_CAP lines) ──
    // Admin-only because logs may include user names + task content.
    if (url.pathname === "/api/server-logs") {
      const token = req.headers.get("Authorization")?.replace("Bearer ", "") || url.searchParams.get("token");
      if (!token) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      const resolved = resolveToken(token);
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "invalid token", ...(tokenRejection(token) ?? {}) }, { status: 401 }));
      if (!isHubAdminCredential(resolved)) return withCors(req, Response.json({ ok: false, error: "admin only" }, { status: 403 }));
      const limit = Math.min(Number(url.searchParams.get("limit")) || 200, LOG_RING_CAP);
      const since = url.searchParams.get("since"); // ISO timestamp; only return logs newer
      let entries = logRing.slice(-limit);
      if (since) entries = entries.filter(e => e.ts > since);
      // Newest first
      entries = entries.slice().reverse();
      return withCors(req, Response.json({ ok: true, logs: entries, capacity: LOG_RING_CAP }));
    }

    // ── REST: audit log (V3) ──
    if (url.pathname === "/api/audit-log") {
      const token = req.headers.get("Authorization")?.replace("Bearer ", "") || url.searchParams.get("token");
      if (!token) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      const resolved = resolveToken(token);
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "invalid token", ...(tokenRejection(token) ?? {}) }, { status: 401 }));
      // 审计日志是账号的记录;节点令牌不能读签发者(常是管理员)的审计日志。
      if (isNodeCredential(resolved)) return userTokenRequired(req);
      const limit = Math.min(Number(url.searchParams.get("limit")) || 50, 200);
      const action = url.searchParams.get("action");
      const userId = url.searchParams.get("user_id");
      let sql = `SELECT ${AUDIT_LOG_REST_SELECT} FROM audit_log WHERE 1=1`;
      const params: any[] = [];
      // Non-admin can only see own logs
      if (resolved.user.role !== "admin") { sql += ` AND user_id = ?${params.length + 1}`; params.push(resolved.user.user_id); }
      if (action) { sql += ` AND action = ?${params.length + 1}`; params.push(action); }
      if (userId && resolved.user.role === "admin") { sql += ` AND user_id = ?${params.length + 1}`; params.push(userId); }
      sql += ` ORDER BY created_at DESC LIMIT ?${params.length + 1}`;
      params.push(limit);
      const logs = db.all(sql, ...params);
      return withCors(req, Response.json({ ok: true, logs, count: logs.length }));
    }

    // ── REST: task events (V2 Sprint 2) ──
    if (url.pathname === "/api/task_events") {
      const taskId = url.searchParams.get("task_id");
      const limit = Math.min(Number(url.searchParams.get("limit")) || 50, 500);
      let sql = `SELECT ${TASK_EVENT_REST_SELECT} FROM task_events WHERE 1=1`;
      const params: any[] = [];
      if (restScope.agentRestriction) {
        // 受限成员:只看得到授权 Agent 时间线上那些任务的事件(#563,与 /api/tasks 同一判据)。
        sql += " AND task_id IN (SELECT task_id FROM tasks WHERE 1=1";
        sql = addAgentTimelineScope(sql, params, restScope, { from: "from_name", to: "to_name", fromNodeId: "from_node_id", toNodeId: "to_node_id" }) + ")";
      } else {
        sql = addNetworkScope(sql, params, restScope);
      }
      if (taskId) { sql += ` AND task_id = ?${params.length + 1}`; params.push(taskId); }
      sql += ` ORDER BY created_at DESC LIMIT ?${params.length + 1}`;
      params.push(limit);
      const rows = db.all(sql, ...params);
      return withCors(req, Response.json({ ok: true, events: rows, count: rows.length }));
    }

    // ── REST: delete node (Dashboard/CLI remote cleanup) ──
    const nodeDeleteMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)$/);
    if (nodeDeleteMatch && req.method === "DELETE") {
      const ref = decodeURIComponent(nodeDeleteMatch[1]);
      const params: any[] = [ref, ref, ref];
      let sql = "SELECT node_id, node_name, alias, network_id, department_id, created_by_node_id, created_by_grant_by FROM nodes WHERE (node_id = ?1 OR node_name = ?2 OR alias = ?3)";
      sql = addNetworkScope(sql, params, restScope);
      sql += " ORDER BY updated_at DESC LIMIT 1";
      const node = db.get<any>(sql, ...params);
      if (!node) return withCors(req, Response.json({ ok: false, error: "node not found" }, { status: 404 }));

      const nodeNetId = node.network_id ?? singleNetworkId(restScope);
      if (!canRestWriteNetwork(restAuth, nodeNetId, isAdmin)) {
        return withCors(req, Response.json({ ok: false, error: "permission_denied" }, { status: 403 }));
      }
      const deptScopeDenied = userDeptScopeDenied(req, restAuth, node);
      if (deptScopeDenied) return deptScopeDenied;
      const nodeWriteDenied = restNodeDenied(req, restAuth, "DELETE /api/nodes/:id", nodeTargetVerdict(node.node_id));
      if (nodeWriteDenied) return nodeWriteDenied;

      // #5975 红线 ②：节点绝不能绕过 delete_node 安全删除管线直接调 REST DELETE /api/nodes/:id 删节点。
      // 仅保留老的手工启动非受权节点通过本机 `anet node delete` 删除自身的兼容路径（test516）。
      if (restAuth?.networkId) {
        const delCaller = resolveLifecycleCaller({
          callerTokenIsNetwork: true,
          callerTokenId: restAuth.tokenId,
          callerAlias: restAuth.tokenName?.startsWith("node:") ? restAuth.tokenName.slice(5) : null,
          enforceUserId: restAuth.userId,
          networkId: node.network_id ?? restAuth.networkId,
        });
        if (
          delCaller.kind === "node"
          && (
            delCaller.isNodeChild
            || delCaller.hasLifecycleGrant
            || delCaller.hasDeleteGrant
            || !!node.created_by_node_id
            || (delCaller.nodeId !== null && delCaller.nodeId !== node.node_id)
          )
        ) {
          auditDelegatedLifecycle({
            action: "node_delegated_lifecycle_denied",
            networkId: node.network_id ?? restAuth.networkId,
            actorNodeId: delCaller.nodeId,
            actorAlias: delCaller.alias,
            grantedByUserId: null,
            grantCapability: "node_delete",
            operation: "delete",
            targetId: node.node_id,
            targetAlias: node.alias,
            departmentId: node.department_id ?? null,
            outcome: "denied",
            reason: "node_delete_must_use_safe_pipeline",
          });
          return withCors(req, Response.json({
            ok: false,
            error: "node_delete_must_use_safe_pipeline",
            message: "节点不能直接调用 DELETE /api/nodes/:id 删除节点，请使用带二次确认与备份的 delete_node 安全删除工具（仅限授权范围内的节点创建子节点）。",
          }, { status: 403 }));
        }
      }

      db.transaction(() => {
        // #5975 补充要求 1（防孤儿）：若被删节点曾代理创建子节点，先将未归属人类的子节点归属到网络 owner/admin，再删行与清授权。
        adoptOrphanChildrenOfDeletedNode(node.node_id, node.network_id ?? null);
        deleteNodeGrants(node.node_id);
        db.run("DELETE FROM nodes WHERE node_id = ?1", [node.node_id]);
        clearNodeFromAgentTeams(node.node_id); // #764
        clearNodeFromCommandConfig(node.node_id); // #6913
        clearNodeFromRequirements(node.node_id); // #3277：卡上指向它的引用一并清掉
        if (node.alias) {
          db.run(
            "DELETE FROM sessions WHERE alias = ?1 AND (network_id = ?2 OR (CAST(?2 AS TEXT) IS NULL AND network_id IS NULL))",
            [node.alias, node.network_id ?? null]
          );
        }
      });

      if (node.alias) {
        pushEvent(node.alias, {
          type: "node_deleted",
          node_id: node.node_id,
          node_name: node.node_name,
          alias: node.alias,
          network_id: node.network_id ?? null,
        }, node.network_id ?? null);
      }

      return withCors(req, Response.json({
        ok: true,
        deleted: true,
        node_id: node.node_id,
        node_name: node.node_name,
        alias: node.alias,
        network_id: node.network_id ?? null,
      }));
    }

    // ── REST: single node config snapshot (RFC-024 B5) ──
    // Dashboard calls this for the snapshot path. Returns the masked
    // {model, flags, config_revision} the node last posted via
    // report_status (B6). NEVER reads per-node files. Network-scoped
    // via addNetworkScope so a netA viewer can't read a netB node.
    // ── #3952 Token 审计（admin 2026-11-05）──
    // GET /api/token-usage?network_id=…&since_hours=24
    //   人（成员/owner/admin）读本网络各节点的 LLM token 计数聚合；节点令牌不给（user_token_required）。
    // 为什么走 REST 而不是 MCP 工具：tools/list 的 user 预算只剩 ~500 B，
    // 而一个带 schema 的新工具要 ~900 B —— 审计页本来就是人看的表，REST 更合适。
    // 只回计数：没有 prompt、没有消息 id、没有凭据（表形状决定的）。
    const pricingPath = url.pathname === "/api/token-usage/pricing" && (req.method === "GET" || req.method === "PUT");
    if (pricingPath || (url.pathname === "/api/token-usage" && req.method === "GET")) {
      const token = requestToken(req, { allowQueryToken: false });
      const resolved = token ? resolveToken(token) : null;
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (isNodeCredential(resolved)) return withCors(req, Response.json({ ok: false, error: "user_token_required" }, { status: 403 }));
      // 作用域用 handler 顶部已解析的 restScope —— 它已经做过「是不是这个网络的成员」，
      // 且 denied 分支在上面统一 return 403。**不要**再在这里自己查一次网络：
      // 上一版调了一个本文件里不存在的 `getNetworkId()` ⇒ 这个端点自 .273 上线起一直 500，
      // 而所有人都只会看到「空了」，不会看到「坏了」。（#3951 由 HTTP 测试抓出）
      // 与 catalog 端点（/api/providers 等）**同一口径**：显式给了就用，没给就回退到
      // 「唯一所属网络」，多个/零个才 400。上一版只认 restScope.networkId，
      // 于是一个只属于一个网络的用户在这里拿到 400、在同一页的 /api/providers 上拿到 200 ——
      // 相邻两个端点对同一用户给不同答案，客户端被迫多写一条分支。
      // 三档，按"信息量从高到低"取：
      //   ① restScope.networkId   —— 显式参数 / 节点绑定 / 管理员指定
      //   ② restScope.networkIds 长度==1 —— 普通用户只属于一个网络
      //   ③ 以上都拿不到时，退回「这个**人**自己所属的网络」再判一次唯一性
      // 为什么需要 ③：authCtx 为 null（无鉴权/遗留全局模式）时 resolveRestNetworkScope
      // 会返回 {networkId: requested||null, networkIds: null} —— 那不是「属于所有网络」，
      // 而是「这份 scope 没带成员信息」。此时若直接 400，唯一所属网络的用户会被拒，
      // 而同一页的 /api/providers 却放行。
      const scopeIds = restScope.networkIds ?? (restScope.networkId ? null : getUserNetworkIds(resolved.user.user_id));
      const netId = restScope.networkId ?? (scopeIds && scopeIds.length === 1 ? scopeIds[0] : null);
      if (!netId) return withCors(req, Response.json({ ok: false, error: "network_required" }, { status: 400 }));
      const raw = Number(url.searchParams.get("since_hours") ?? 24);
      const sinceHours = Number.isFinite(raw) ? Math.max(1, Math.min(24 * 90, Math.floor(raw))) : 24;
      const nodeIdRaw = (url.searchParams.get("node_id") ?? "").trim();
      const filterNodeId = nodeIdRaw.length > 0 && nodeIdRaw.length <= 200 ? nodeIdRaw : null;
      // #6403 — Enforce caller's strict visible node scope across ALL token-usage subqueries.
      const usageScope = resolveTokenUsageScope(netId, resolved, restScope, isAdmin);
      const role = resolvedCallerNetworkRole(resolved, netId);
      const canManagePricing = !resolved.isNodeChild && usageScope.level === "network"
        && (resolved.user.role === "admin" || role === "owner" || role === "admin");
      if (pricingPath) {
        if (!canManagePricing || url.searchParams.get("network_id") !== netId) {
          return withCors(req, Response.json({ ok: false, error: "forbidden" }, { status: 403 }));
        }
        const visibility = createModelVisibilityResolver({
          networkIds: [netId], caller: { humanUserId: resolved.user.user_id },
        });
        return withCors(req, await handleTurnPriceRule(req, netId, resolved.user.user_id,
          visibility.hasAnyHidden ? visibility.hiddenNodeIdsForNetwork(netId) : null));
      }
      if (filterNodeId && usageScope.allowedNodeIds !== null && !usageScope.allowedNodeIds.has(filterNodeId)) {
        return withCors(req, Response.json({ ok: false, error: "forbidden" }, { status: 403 }));
      }
      // Capture once so the price and token windows cannot straddle a UTC hour boundary.
      const readOpts: TokenUsageReadOpts = {
        nowMs: Date.now(),
        nodeId: filterNodeId,
        allowedNodeIds: usageScope.allowedNodeIds,
      };
      const nodes = readTokenUsage(netId, sinceHours, readOpts);
      const totals = sumTokenUsage(nodes);
      const includeWindowsParam = (url.searchParams.get("include_windows") ?? "").trim().toLowerCase();
      const windowsParam = (url.searchParams.get("windows") ?? "").trim().toLowerCase();
      const wantWindows = includeWindowsParam === "1" || includeWindowsParam === "true" || windowsParam.length > 0;
      const windows = wantWindows ? (() => {
        const tokens = windowsParam ? windowsParam.split(",").map((t) => t.trim()).filter(Boolean) : [];
        let wantH24 = includeWindowsParam === "1" || includeWindowsParam === "true";
        let wantD7 = wantH24;
        for (const t of tokens) {
          if (t === "24h" || t === "h24" || t === "24") wantH24 = true;
          else if (t === "7d" || t === "d7" || t === "168h" || t === "168") wantD7 = true;
        }
        if (!wantH24 && !wantD7) { wantH24 = true; wantD7 = true; }
        const out: Record<string, { since_hours: number; nodes: ReturnType<typeof readTokenUsage>; totals: ReturnType<typeof sumTokenUsage> }> = {};
        if (wantH24) {
          const n24 = sinceHours === 24 ? nodes : readTokenUsage(netId, 24, readOpts);
          out.h24 = { since_hours: 24, nodes: n24, totals: sinceHours === 24 ? totals : sumTokenUsage(n24) };
        }
        if (wantD7) {
          const n7d = sinceHours === 168 ? nodes : readTokenUsage(netId, 168, readOpts);
          out.d7 = { since_hours: 168, nodes: n7d, totals: sinceHours === 168 ? totals : sumTokenUsage(n7d) };
        }
        return out;
      })() : undefined;
      const includeSeriesParam = (url.searchParams.get("include_series") ?? "").trim().toLowerCase();
      const includeSeries = includeSeriesParam === "1" || includeSeriesParam === "true";
      const rawSeriesDays = url.searchParams.get("series_days") ?? url.searchParams.get("days");
      const parsedSeriesDays = rawSeriesDays !== null && rawSeriesDays.trim() !== "" ? Number(rawSeriesDays) : 30;
      const seriesDays = Number.isFinite(parsedSeriesDays) ? Math.max(1, Math.min(90, Math.floor(parsedSeriesDays))) : 30;
      const includeBreakdownParam = (url.searchParams.get("include_breakdown") ?? "").trim().toLowerCase();
      const includeBreakdown = includeBreakdownParam === "1" || includeBreakdownParam === "true";
      return withCors(req, Response.json({
        ok: true, network_id: netId, since_hours: sinceHours,
        ...(url.searchParams.get("include_subscription_month") === "1"
          ? { subscription_month: readSubscriptionMonth(netId, readOpts) } : {}),
        ...(filterNodeId ? { node_id: filterNodeId } : {}),
        // 空表也要说清口径：0 行可能因为「没人上报」，也可能因为「窗口里没用量」。
        note: nodes.length ? undefined : "这个窗口里没有任何节点上报过 token 用量（不是「用量为 0」）",
        nodes, totals,
        ...(windows ? { windows } : {}),
        ...(includeSeries ? {
          hourly_24h: readTokenUsageHourly24h(netId, readOpts),
          daily_30d: readTokenUsageDailySeries(netId, seriesDays, readOpts),
        } : {}),
        ...(includeBreakdown ? (() => {
          const usageVis = createModelVisibilityResolver({
            networkIds: [netId],
            caller: { humanUserId: resolved.user.user_id },
          });
          const hiddenNodeIds = usageVis.hasAnyHidden
            ? usageVis.hiddenNodeIdsForNetwork(netId, usageScope.allowedNodeIds ?? undefined)
            : null;
          return {
            by_model: readTokenUsageByModel(netId, sinceHours, {
              ...(readOpts ?? {}),
              ...(hiddenNodeIds && hiddenNodeIds.size > 0 ? { hiddenNodeIds } : {}),
            }),
            by_department: readTokenUsageByDepartment(netId, sinceHours, readOpts),
            ...(canManagePricing ? { can_manage_pricing: true } : {}),
            turn_costs: readNetworkTurnCosts(netId, sinceHours, readOpts),
          };
        })() : {}),
        // #3950 —— 分母。只有 1 行时，读表的人必须能分清「只有 1 台在干活」还是「只有 1 台有这能力」。
        coverage: tokenUsageCoverage(
          netId,
          nodes.length,
          (sql: string, ...params: any[]) => db.all(sql, ...params),
          usageScope.allowedNodeIds !== null ? readOpts : undefined,
        ),
        // #6403 — Backward-compatible scope metadata describing whether caller sees full network or scoped subset.
        scope: { level: usageScope.level, visible_node_count: usageScope.visibleNodeCount },
      }, { headers: { "Cache-Control": "private, no-store" } }));
    }

    // ── #6757 (GH #4469 PR1): Node-authenticated per-turn & hourly token usage ingestion ──
    if (url.pathname === "/api/token-usage" && req.method === "POST") {
      const noStore = { headers: { "Cache-Control": "no-store" } };
      const token = requestToken(req, { allowQueryToken: false });
      const resolved = token ? resolveToken(token) : null;
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401, ...noStore }));
      if (!isNodeCredential(resolved) || !resolved.networkId || !resolved.tokenId) {
        return withCors(req, Response.json({ ok: false, error: "node_token_required" }, { status: 403, ...noStore }));
      }
      const caller = resolveNodeCaller(resolved.tokenId);
      if (!caller.ok || caller.kind !== "node") {
        return withCors(req, Response.json({ ok: false, error: caller.ok ? "node_not_registered" : caller.reason }, { status: 403, ...noStore }));
      }
      const clHeader = Number(req.headers.get("content-length") ?? "");
      if (Number.isFinite(clHeader) && clHeader > 16_384) {
        return withCors(req, Response.json({ ok: false, error: "payload_too_large" }, { status: 413, ...noStore }));
      }
      let body: Record<string, unknown>;
      try {
        const rawText = await req.text();
        if (Buffer.byteLength(rawText, "utf8") > 16_384) return withCors(req, Response.json({ ok: false, error: "payload_too_large" }, { status: 413, ...noStore }));
        const parsed = JSON.parse(rawText);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400, ...noStore }));
        body = parsed as Record<string, unknown>;
      } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400, ...noStore }));
      }
      if (body.turn_key !== undefined && body.turn_key !== null && body.turn_key !== "") {
        const r = reportTurnTokenUsage({
          networkId: caller.networkId, nodeId: caller.nodeId,
          turnKey: typeof body.turn_key === "string" ? body.turn_key : "",
          taskId: body.task_id as any, sessionKey: body.session_key as any, hour: body.hour as any,
          model: body.model as any, billingMode: body.billing_mode as any,
          uncachedInputTokens: body.uncached_input_tokens as any, inputTokens: body.input_tokens as any,
          cacheReadTokens: body.cache_read_tokens as any, outputTokens: body.output_tokens as any,
          reasoningTokens: body.reasoning_tokens as any,
          reportedCostUsd: body.reported_cost_usd as any, costUsd: body.cost_usd as any,
        });
        return withCors(req, Response.json(r.ok ? { ...r, mode: "turn" } : r, { status: r.ok ? 200 : 400, ...noStore }));
      }
      const legacy = reportTokenUsage({
        networkId: caller.networkId, nodeId: caller.nodeId,
        hour: typeof body.hour === "string" ? body.hour : null, model: typeof body.model === "string" ? body.model : null,
        inputTokens: (body.uncached_input_tokens ?? body.input_tokens) as any, outputTokens: body.output_tokens as any,
        cacheReadTokens: body.cache_read_tokens as any, turns: body.turns as any,
        costUsd: (body.reported_cost_usd ?? body.cost_usd) as any,
      });
      return withCors(req, Response.json(legacy.ok ? { ...legacy, mode: "hourly" } : legacy, { status: legacy.ok ? 200 : 400, ...noStore }));
    }

    // ── #6757 (GH #4469 PR1): Per-task token & three-state cost summary (permission-gated) ──
    const taskTokenUsageMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/token-usage$/);
    if (taskTokenUsageMatch && req.method === "GET") {
      const noStore = { headers: { "Cache-Control": "no-store" } };
      const token = requestToken(req, { allowQueryToken: false });
      const resolved = token ? resolveToken(token) : null;
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401, ...noStore }));
      if (isNodeCredential(resolved)) return withCors(req, Response.json({ ok: false, error: "user_token_required" }, { status: 403, ...noStore }));
      let taskId = "";
      try { taskId = decodeURIComponent(taskTokenUsageMatch[1] ?? "").trim(); } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_task_id" }, { status: 400, ...noStore }));
      }
      if (!taskId || taskId.length > 200) return withCors(req, Response.json({ ok: false, error: "invalid_task_id" }, { status: 400, ...noStore }));
      const taskParams: any[] = [taskId];
      const taskSql = addAgentTimelineScope("SELECT task_id, network_id, to_node_id FROM tasks WHERE task_id = ?1", taskParams, restScope, {
        from: "from_name", to: "to_name", fromNodeId: "from_node_id", toNodeId: "to_node_id",
      });
      const taskRow = db.get<{ task_id: string; network_id: string | null; to_node_id: string | null }>(taskSql, ...taskParams);
      const taskNetId = taskRow ? (taskRow.network_id ?? singleNetworkId(restScope)) : null;
      if (!taskRow || !taskNetId) return withCors(req, Response.json({ ok: false, error: "task_not_found" }, { status: 404, ...noStore }));
      const usageScope = resolveTokenUsageScope(taskNetId, resolved, restScope, isAdmin);
      if (usageScope.allowedNodeIds !== null && taskRow.to_node_id && !usageScope.allowedNodeIds.has(taskRow.to_node_id)) {
        return withCors(req, Response.json({ ok: false, error: "forbidden" }, { status: 403, ...noStore }));
      }
      const usageVis = createModelVisibilityResolver({ networkIds: [taskNetId], caller: { humanUserId: resolved.user.user_id } });
      const hiddenNodeIds = usageVis.hasAnyHidden ? usageVis.hiddenNodeIdsForNetwork(taskNetId, usageScope.allowedNodeIds ?? undefined) : null;
      const { summary, nodeIds, singleSession } = readTaskTurnTokenUsage(taskNetId, taskRow.task_id, { hiddenNodeIds });
      if (usageScope.allowedNodeIds !== null && [...nodeIds].some((nid) => !usageScope.allowedNodeIds!.has(nid))) {
        return withCors(req, Response.json({ ok: false, error: "forbidden" }, { status: 403, ...noStore }));
      }
      // Only the current visible reply requests this. Never send runtime
      // session ids in the feed or guess a key from the worker alias.
      let sessionUsage;
      const nodeId = taskRow.to_node_id;
      if (url.searchParams.get("include_session") === "1" && singleSession && nodeId && nodeIds.has(nodeId)
          && !(restScope.agentRestriction?.networkIds.includes(taskNetId) && usernameIsAgentAlias(taskNetId, restScope.agentRestriction.username))
          && tokenUsageNodeExists(taskNetId, nodeId)) {
        const session = readSessionTurnTokenUsage(taskNetId, nodeId, singleSession, { hiddenNodeIds });
        sessionUsage = { node_id: nodeId, task_count: session.taskCount, ...session.summary };
      }
      return withCors(req, Response.json({ ok: true, task_id: taskRow.task_id, network_id: taskNetId,
        ...summary, ...(sessionUsage ? { session_usage: sessionUsage } : {}) }, { status: 200, ...noStore }));
    }

    // ── #6757 (GH #4469 PR1): Per-session token & three-state cost summary (permission-gated) ──
    if (url.pathname === "/api/sessions/token-usage" && req.method === "GET") {
      const noStore = { headers: { "Cache-Control": "no-store" } };
      const token = requestToken(req, { allowQueryToken: false });
      const resolved = token ? resolveToken(token) : null;
      if (!resolved) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401, ...noStore }));
      if (isNodeCredential(resolved)) return withCors(req, Response.json({ ok: false, error: "user_token_required" }, { status: 403, ...noStore }));
      const scopeIds = restScope.networkIds ?? (restScope.networkId ? null : getUserNetworkIds(resolved.user.user_id));
      const netId = restScope.networkId ?? (scopeIds && scopeIds.length === 1 ? scopeIds[0] : null);
      if (!netId) return withCors(req, Response.json({ ok: false, error: "network_required" }, { status: 400, ...noStore }));
      const nodeId = (url.searchParams.get("node_id") ?? "").trim();
      const sessionKey = (url.searchParams.get("session_key") ?? "").trim();
      if (!nodeId || nodeId.length > 200) return withCors(req, Response.json({ ok: false, error: "node_id_required" }, { status: 400, ...noStore }));
      if (!sessionKey || sessionKey.length > 200) return withCors(req, Response.json({ ok: false, error: "session_key_required" }, { status: 400, ...noStore }));
      const usageScope = resolveTokenUsageScope(netId, resolved, restScope, isAdmin);
      const aliasCollides = Boolean(restScope.agentRestriction?.networkIds.includes(netId) && usernameIsAgentAlias(netId, restScope.agentRestriction.username));
      if (aliasCollides || (usageScope.allowedNodeIds !== null && !usageScope.allowedNodeIds.has(nodeId))) {
        return withCors(req, Response.json({ ok: false, error: "forbidden" }, { status: 403, ...noStore }));
      }
      const nodeExists = tokenUsageNodeExists(netId, nodeId);
      if (!nodeExists) return withCors(req, Response.json({ ok: false, error: "node_not_found" }, { status: 404, ...noStore }));
      const usageVis = createModelVisibilityResolver({ networkIds: [netId], caller: { humanUserId: resolved.user.user_id } });
      const hiddenNodeIds = usageVis.hasAnyHidden ? usageVis.hiddenNodeIdsForNetwork(netId, usageScope.allowedNodeIds ?? undefined) : null;
      const { summary, taskCount } = readSessionTurnTokenUsage(netId, nodeId, sessionKey, { hiddenNodeIds });
      return withCors(req, Response.json({ ok: true, network_id: netId, node_id: nodeId, session_key: sessionKey, task_count: taskCount, ...summary }, { status: 200, ...noStore }));
    }

    const nodeConfigMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)\/config$/);
    if (nodeConfigMatch && req.method === "GET") {
      const nodeId = decodeURIComponent(nodeConfigMatch[1] ?? "");
      const params: any[] = [nodeId];
      let sql = "SELECT node_id, alias, network_id, department_id, owner_user_id, runtime, config_revision, config_snapshot FROM nodes WHERE node_id = ?1";
      sql = addNetworkScope(sql, params, restScope);
      sql += " LIMIT 1";
      const node = db.get<any>(sql, ...params);
      if (!node) {
        return withCors(req, Response.json({ ok: false, error: "node_not_found", node_id: nodeId }, { status: 404 }));
      }
      // #3665 —— 部门范围管理者读单个节点的配置详情，也要落在管理范围内（不止列表收窄）。
      const readDeptDenied = userDeptScopeDenied(req, restAuth, node);
      if (readDeptDenied) return readDeptDenied;
      let snapshot: any = {};
      if (node.config_snapshot) {
        try { snapshot = JSON.parse(node.config_snapshot); } catch { snapshot = {}; }
      }
      const cfgVisCaller = modelVisibilityCallerFromAuth(restAuth);
      const hideConfigModel = createModelVisibilityResolver({
        networkIds: [node.network_id],
        caller: cfgVisCaller,
      }).shouldHideNodeModel(node.node_id, node.network_id, node.owner_user_id ?? null);
      // #3146 —— 上一次下发的**结局**。没有这一格时，客户端只能靠
      // 「config_revision 有没有涨」推断，涨不了就一律显示成 timeout（「90s 内没回来，去看日志」），
      // 而生产上真实结局是 rejected，原因（OpenCode V2 session is not running）就写在本库里。
      // ⇒ 读者拿不到答案，于是被指去机器上看日志 —— 一句话把人送错了层。
      const rawLastUpdate = readLastConfigUpdate(
        (sql: string, ...params: any[]) => (db.get as any)(sql, ...params),
        node.node_id,
        // #4499 —— 排队后被应用的那种下发：ack 当时是 rejected/variant_busy，
        // 节点随后把档位改过去了。用「当前回读的档位」判断它到底生效了没有。
        { currentVariant: typeof snapshot.modelVariant === "string" ? snapshot.modelVariant : null },
      );
      const lastUpdate = hideConfigModel && rawLastUpdate
        ? { ...rawLastUpdate, requested_model: null, requested_variant: null }
        : rawLastUpdate;
      const canViewSourceRepo = (() => {
        if (!restAuth?.userId || restAuth.networkId) return false;
        const netId = node.network_id;
        if (!netId) return false;
        if (isAdmin) return true;
        const role = restCallerNetworkRole(restAuth, netId);
        if (role === "owner") return true;
        const scope = userManageScope(netId, restAuth.userId);
        if (scope.kind === "global") return true;
        if (role === "admin" && scope.deptIds.size === 0) return true;
        const allowed = new Set<string>([...scope.deptIds, ...managedDepartmentIds(netId, restAuth.userId)]);
        if (allowed.size === 0) return false;
        if (!node.department_id) return false;
        return allowed.has(node.department_id);
      })();
      return withCors(req, Response.json({
        ok: true,
        node_id: node.node_id,
        alias: node.alias,
        network_id: node.network_id,
        config_revision: node.config_revision || 0,
        ...(!hideConfigModel && typeof node.runtime === "string" ? { runtime: node.runtime } : {}),
        model: hideConfigModel ? null : (snapshot.model ?? null),
        ...(!hideConfigModel && typeof snapshot.model_effective === "string" ? { model_effective: snapshot.model_effective } : {}),
        ...(!hideConfigModel && Object.prototype.hasOwnProperty.call(snapshot, "modelVariant") ? { modelVariant: snapshot.modelVariant } : {}),
        // Agent (Build): the live session's agent, plus whether this node can
        // switch it at all. Absent key = node never reported (not "build").
        opencode_agent_config_capable: snapshot.opencode_agent_config_capable === true,
        ...(typeof snapshot.opencode_agent_current === "string" ? { agent: snapshot.opencode_agent_current } : {}),
        ...(Array.isArray(snapshot.opencode_agents) ? { agents: snapshot.opencode_agents } : {}),
        opencode_variant_config_capable: snapshot.opencode_variant_config_capable === true,
        ...(snapshot.agy_hot_model_capable === true ? { agy_hot_model_capable: true } : {}),
        ...(snapshot.agy_login_capable === true ? { agy_login_capable: true } : {}),
        ...(() => {
          const codexProj = sanitizeCodexLoginProjection(snapshot);
          const codexCat = projectCodexCatalog(snapshot);
          const codexQuota = sanitizeCodexQuotaForSnapshot(snapshot);
          return {
            ...(codexProj.codex_login_capable === true ? { codex_login_capable: true } : {}),
            ...(codexProj.codex_login_state ? { codex_login_state: codexProj.codex_login_state } : {}),
            ...(codexProj.codex_account ? { codex_account: codexProj.codex_account } : {}),
            ...(!hideConfigModel && codexCat.codex_models ? { codex_models: codexCat.codex_models } : {}),
            ...(!hideConfigModel && codexCat.codex_model_efforts ? { codex_model_efforts: codexCat.codex_model_efforts } : {}),
            ...(codexCat.codex_hot_config_capable === true ? { codex_hot_config_capable: true } : {}),
            ...(codexCat.codex_provider_switch_capable === true ? { codex_provider_switch_capable: true } : {}),
            ...(!hideConfigModel && codexCat.codex_model_source ? { codex_model_source: codexCat.codex_model_source } : {}),
            ...(codexQuota ? { codex_quota: codexQuota } : {}),
          };
        })(),
        ...(() => {
          const grokProj = sanitizeGrokLoginProjection(snapshot);
          const grokCat = projectGrokCatalog(snapshot, { hideSwitches: hideConfigModel || !isGrokAcpRuntime(node.runtime) });
          const grokQuota = sanitizeGrokQuotaForSnapshot(snapshot);
          return {
            ...(grokProj.grok_login_capable === true ? { grok_login_capable: true } : {}),
            ...(grokProj.grok_login_state ? { grok_login_state: grokProj.grok_login_state } : {}),
            ...(grokProj.grok_account ? { grok_account: grokProj.grok_account } : {}),
            ...(!hideConfigModel && grokCat.grok_models ? { grok_models: grokCat.grok_models } : {}),
            ...(!hideConfigModel && grokCat.grok_model_efforts ? { grok_model_efforts: grokCat.grok_model_efforts } : {}),
            ...(!hideConfigModel && grokCat.grok_model_contexts ? { grok_model_contexts: grokCat.grok_model_contexts } : {}),
            ...(grokCat.grok_model_switch ? { grok_model_switch: grokCat.grok_model_switch } : {}),
            ...(grokCat.grok_reasoning_effort_switch ? { grok_reasoning_effort_switch: grokCat.grok_reasoning_effort_switch } : {}),
            ...(grokCat.grok_hot_config_capable !== null ? { grok_hot_config_capable: grokCat.grok_hot_config_capable } : {}),
            ...(grokCat.grok_hot_model_capable !== null ? { grok_hot_model_capable: grokCat.grok_hot_model_capable } : {}),
            ...(grokQuota ? { grok_quota: grokQuota } : {}),
          };
        })(),
        ...sanitizeWorktreeMetadata(snapshot, { includeSourceRepo: canViewSourceRepo }),
        flags: hideConfigModel ? redactSnapshotModelFields(snapshot.flags ?? {}) : (snapshot.flags ?? {}),
        config_update_capable: snapshot.config_update_capable ?? false,
        ...(() => {
          const sessions = projectParallelSessions(snapshot.multi_session);
          if (!sessions) return {};
          const role = restCallerNetworkRole(restAuth, node.network_id);
          return { multi_session: { ...sessions,
            can_manage: !!restAuth?.userId && !restAuth.networkId && !restAuth.isNodeChild && (role === "owner" || role === "admin"),
            supervised: parallelSupervisorReady(snapshot),
          } };
        })(),
        // null = 这个节点从来没有被下发过配置（与「下发过但还没终局」是两件事）
        last_update: lastUpdate,
      }));
    }

    // ── #462 REST: set / clear a node's custom avatar ──
    // PUT /api/nodes/:ref/avatar  body: { "avatar_url": "https://…" | null }
    //
    // Deliberately NOT part of the RFC-024 config-apply pipeline: avatar
    // is a pure display attribute — nothing for agent-node to consume, no
    // config_revision / ack round-trip, no restart tier. Persisted on the
    // nodes row and served back via GET /api/nodes (cross-device).
    //
    // Auth: same write gate as node delete above — network-scoped lookup
    // + canRestWriteNetwork (member with role above viewer, or admin, or
    // legacy master token). Value passes validateAvatarUrl (http/https
    // only, ≤ 2048 chars, no control chars — XSS boundary, see
    // avatar-validate.ts).
    // ── REST: node DISPLAY attributes (display_name / team / tags) ──
    // Companion to the avatar route below: hub-side presentation fields that
    // agent-node does not consume, so they deliberately bypass the RFC-024
    // config-apply pipeline (no doorbell, no ack, no config_revision bump).
    //
    // Unlike avatar, these are multi-field and multi-editor, so they carry
    // their OWN optimistic lock (`attrs_revision`). A stale base revision is
    // a 409 with the current value, mirroring update_node_config's contract
    // so the dashboard can reuse its conflict-resolution UX.
    //
    // NOT editable here: `alias` (message-routing key) and `node_name`
    // (addressing key). Renaming those must go through the rename 2PC at
    // /api/node-rename/* which cascades sessions + api_tokens + SSE cleanup;
    // a single-table UPDATE would strand the node (see #146).
    const nodeAttrsMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)\/attrs$/);
    if (nodeAttrsMatch && req.method === "PUT") {
      let attrsBody: any;
      try {
        attrsBody = await req.json();
      } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 }));
      }
      const ref = decodeURIComponent(nodeAttrsMatch[1]);
      const params: any[] = [ref, ref, ref];
      let sql = "SELECT node_id, alias, network_id, department_id, display_name, team, tags, description, attrs_revision FROM nodes WHERE (node_id = ?1 OR node_name = ?2 OR alias = ?3)";
      sql = addNetworkScope(sql, params, restScope);
      sql += " ORDER BY updated_at DESC LIMIT 1";
      const node = db.get<any>(sql, ...params);
      if (!node) return withCors(req, Response.json({ ok: false, error: "node not found" }, { status: 404 }));

      const nodeNetId = node.network_id ?? singleNetworkId(restScope);
      if (!canRestWriteNetwork(restAuth, nodeNetId, isAdmin)) {
        return withCors(req, Response.json({ ok: false, error: "permission_denied" }, { status: 403 }));
      }
      const attrsDeptDenied = userDeptScopeDenied(req, restAuth, node);
      if (attrsDeptDenied) return attrsDeptDenied;
      const nodeWriteDenied = restNodeDenied(req, restAuth, "PUT /api/nodes/:id/attrs", nodeTargetVerdict(node.node_id));
      if (nodeWriteDenied) return nodeWriteDenied;

      // Optimistic lock BEFORE any narrowing work, so a losing writer never
      // has side effects.
      const currentRev = Number(node.attrs_revision ?? 0);
      const baseRev = attrsBody?.base_attrs_revision;
      if (typeof baseRev !== "number" || !Number.isInteger(baseRev) || baseRev < 0) {
        return withCors(req, Response.json({
          ok: false, error: "base_attrs_revision required (integer >= 0)",
        }, { status: 400 }));
      }
      if (baseRev !== currentRev) {
        return withCors(req, Response.json({
          ok: false,
          error: "attrs_revision_conflict",
          current_attrs_revision: currentRev,
          message: "another editor changed this node's attributes; re-read and retry",
        }, { status: 409 }));
      }

      // Scalars reject on wrong type (never coerce); tags drop junk per item.
      const nextDisplay = "display_name" in attrsBody
        ? validateScalarAttr(attrsBody.display_name, "display_name")
        : null;
      if (nextDisplay && !nextDisplay.ok) {
        return withCors(req, Response.json({ ok: false, error: "invalid_display_name", reason: nextDisplay.reason }, { status: 400 }));
      }
      const nextTeam = "team" in attrsBody ? validateScalarAttr(attrsBody.team, "team") : null;
      if (nextTeam && !nextTeam.ok) {
        return withCors(req, Response.json({ ok: false, error: "invalid_team", reason: nextTeam.reason }, { status: 400 }));
      }
      const nextTags = "tags" in attrsBody ? narrowTags(attrsBody.tags) : null;
      // 职责介绍(多行,≤ 1000 字);类型错 → 400,和 display_name 同一姿态。
      const nextDescription = "description" in attrsBody ? validateDescription(attrsBody.description) : null;
      if (nextDescription && !nextDescription.ok) {
        return withCors(req, Response.json({ ok: false, error: "invalid_description", reason: nextDescription.reason }, { status: 400 }));
      }
      // 职责介绍是节点对外的「名片」:节点令牌只许写**自己的**,不看 node-permissions 开关(那个开关在 off / log 时会放行
      // 「写别的节点」—— 对展示名还算无害,对名片就是冒名)。人(用户令牌)照旧按网络写权限。
      if (nextDescription && restAuth?.networkId) {
        const caller = nodeIdentity(restAuth.tokenId, restAuth.networkId);
        const self = !!caller && ((!!caller.nodeId && caller.nodeId === node.node_id) || (!!node.alias && caller.aliases.includes(node.alias)));
        if (!self) {
          return withCors(req, Response.json({ ok: false, error: "description_self_only", message: "a node may only edit its own description; ask a person to edit another node's" }, { status: 403 }));
        }
      }

      // Only the supplied fields move; the rest keep their stored value.
      const sets: string[] = [];
      const vals: any[] = [];
      if (nextDisplay) { sets.push(`display_name = ?${vals.length + 1}`); vals.push(nextDisplay.value); }
      if (nextTeam) { sets.push(`team = ?${vals.length + 1}`); vals.push(nextTeam.value); }
      if (nextTags) { sets.push(`tags = ?${vals.length + 1}`); vals.push(JSON.stringify(nextTags)); }
      if (nextDescription) { sets.push(`description = ?${vals.length + 1}`); vals.push(nextDescription.value); }
      // A no-op patch still bumps the revision: the caller observed a state
      // and asserted it, so honouring the CAS keeps client counters in step.
      sets.push(`attrs_revision = ?${vals.length + 1}`); vals.push(currentRev + 1);
      sets.push(`updated_at = datetime('now')`);
      vals.push(node.node_id);
      // Guard the UPDATE with the same revision so two concurrent writers
      // that both passed the read above cannot both land.
      vals.push(currentRev);
      const res = db.run(
        `UPDATE nodes SET ${sets.join(", ")} WHERE node_id = ?${vals.length - 1} AND attrs_revision = ?${vals.length}`,
        vals,
      );
      if (!res.changes) {
        const fresh = db.get<any>("SELECT attrs_revision FROM nodes WHERE node_id = ?1", node.node_id);
        return withCors(req, Response.json({
          ok: false,
          error: "attrs_revision_conflict",
          current_attrs_revision: Number(fresh?.attrs_revision ?? currentRev),
          message: "another editor changed this node's attributes; re-read and retry",
        }, { status: 409 }));
      }
      logAudit(restAuth?.userId ?? null, restAuth?.username ?? null, "node_attrs_updated", "node", node.node_id,
        JSON.stringify({ display_name: nextDisplay?.value ?? undefined, team: nextTeam?.value ?? undefined, tags: nextTags ?? undefined, description_changed: nextDescription ? true : undefined }),
        undefined, nodeNetId ?? undefined);
      const after = db.get<any>(
        "SELECT display_name, team, tags, description, attrs_revision FROM nodes WHERE node_id = ?1", node.node_id);
      return withCors(req, Response.json({
        ok: true,
        node_id: node.node_id,
        alias: node.alias,
        display_name: after?.display_name ?? null,
        team: after?.team ?? null,
        tags: parseStoredTags(after?.tags),
        description: after?.description ?? null,
        attrs_revision: Number(after?.attrs_revision ?? currentRev + 1),
      }));
    }

    const nodeAvatarMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)\/avatar$/);
    if (nodeAvatarMatch && req.method === "PUT") {
      let avatarBody: any;
      try {
        avatarBody = await req.json();
      } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 }));
      }
      const validated = validateAvatarUrl(avatarBody?.avatar_url);
      if (!validated.ok) {
        return withCors(req, Response.json({ ok: false, error: "invalid_avatar_url", reason: validated.reason }, { status: 400 }));
      }
      const ref = decodeURIComponent(nodeAvatarMatch[1]);
      const params: any[] = [ref, ref, ref];
      let sql = "SELECT node_id, alias, network_id FROM nodes WHERE (node_id = ?1 OR node_name = ?2 OR alias = ?3)";
      sql = addNetworkScope(sql, params, restScope);
      sql += " ORDER BY updated_at DESC LIMIT 1";
      const node = db.get<any>(sql, ...params);
      if (!node) return withCors(req, Response.json({ ok: false, error: "node not found" }, { status: 404 }));

      const nodeNetId = node.network_id ?? singleNetworkId(restScope);
      if (!canRestWriteNetwork(restAuth, nodeNetId, isAdmin)) {
        return withCors(req, Response.json({ ok: false, error: "permission_denied" }, { status: 403 }));
      }
      const nodeWriteDenied = restNodeDenied(req, restAuth, "PUT /api/nodes/:id/avatar", nodeTargetVerdict(node.node_id));
      if (nodeWriteDenied) return nodeWriteDenied;

      db.run(
        "UPDATE nodes SET avatar_url = ?1, updated_at = datetime('now') WHERE node_id = ?2",
        [validated.value, node.node_id]
      );
      return withCors(req, Response.json({ ok: true, node_id: node.node_id, alias: node.alias, avatar_url: validated.value }));
    }

    // ── REST: nodes table (V2 Sprint 2) ──
    // Explicit column list — NOT `SELECT *`. Two reasons:
    //   1. `SELECT *` silently broadcasts any column added later to the
    //      response (RFC-024 added config_revision/config_snapshot which
    //      the dashboard's GET /api/nodes/:id/config endpoint owns;
    //      RFC-028 will add more vault-flavored columns). Tests asserting
    //      response shape break on every ALTER; integrations that key
    //      off Object.keys() can pick up internals.
    //   2. The list endpoint and the per-node config snapshot endpoint
    //      have different consumer contracts; this list should be the
    //      stable, dashboard-facing fields only.
    // Add a new column to this list explicitly when a real client needs
    // it; do NOT switch back to SELECT *.
    // ── REST: list host_supervisor daemons (RFC-026 §9.2.2 / #338 PR2) ──
    // Mirror of the `list_host_supervisors` MCP tool for non-MCP callers.
    // Same SQL + role-extract + member-脱敏 logic; SEC-1 scoped via REST
    // auth pipeline (restScope). Returns {ok, daemons:[...], count}.
    // ── REST: one node_create_request's outcome (app#… 桌面向导) ──
    // 向导 POST create_node 后只会轮询「子节点注册了没」,daemon 回的失败原因(ack_create_request 写进
    // node_create_requests.status/error)此前没有任何读接口 —— 用户只看到「24s 没注册」。
    // 这里按 request_id 读一行;网络作用域与其它 REST 相同(addNetworkScope),无用户上下文 401。
    if (url.pathname === "/api/node-create-requests" && req.method === "GET") {
      if (!restAuth) {
        return withCors(req, Response.json({ ok: false, error: "auth_required" }, { status: 401 }));
      }
      const requestId = url.searchParams.get("request_id")?.trim() ?? "";
      if (!requestId) {
        return withCors(req, Response.json({ ok: false, error: "request_id_required" }, { status: 400 }));
      }
      const params: any[] = [requestId];
      let sql = `SELECT request_id, daemon_node_id, child_name, network_id, runtime, model, status, error,
                        created_at, delivered_at, acked_at, child_node_id, launch_verified_at
                 FROM node_create_requests WHERE request_id = ?1`;
      sql = addNetworkScope(sql, params, restScope);
      const row = db.get<Record<string, unknown>>(sql, ...params);
      if (!row) {
        // 不存在与不在你作用域内长一样:不泄漏别的网络里有没有这个 id。
        return withCors(req, Response.json({ ok: false, error: "request_not_found" }, { status: 404 }));
      }
      return withCors(req, Response.json({ ok: true, request: row }));
    }

    if (url.pathname === "/api/host-supervisors") {
      // #380 — utok callers with exactly one accessible network get a
      // safe fallback so the create-node wizard doesn't have to bake
      // network_id into every request (it was hard-4xxing when the
      // dashboard omitted the query param — that's what "hub 400" was).
      // `singleNetworkId` returns:
      //   - scope.networkId when it's set (ntok binding, or an
      //     explicitly-requested network the user has verified access to)
      //   - the sole member of scope.networkIds when the utok user
      //     belongs to exactly one network (safe unambiguous fallback)
      //   - null when the user belongs to 0 or 2+ networks (authz
      //     boundary — refuse to guess which one, mirrors 通信龙 spec
      //     "别 fallback 到错 network")
      // The 400 branch is retained for the ambiguous / no-access cases
      // and distinguishes them in the error message so the client can
      // recover (send network_id explicitly).
      const effectiveNetId = singleNetworkId(restScope);
      if (!effectiveNetId) {
        const memberships = restScope.networkIds?.length ?? 0;
        const error = memberships > 1
          ? "network_id_required_multi"
          : "missing_network_id";
        return withCors(req, Response.json({ ok: false, error, memberships }, { status: 400 }));
      }
      // 多用户 Agent 权限:daemon 也是 Agent,受限成员看不到。
      if (restAuth && !isAdmin && isAgentRestricted(restAuth.userId, effectiveNetId)) {
        return withCors(req, Response.json({ ok: true, daemons: [], count: 0 }));
      }
      // Role for member-脱敏 (admin/owner = full host_telemetry, others = masked)
      let isPrivileged = false;
      if (restAuth?.userId) {
        const role = restCallerNetworkRole(restAuth, effectiveNetId);
        isPrivileged = role === "admin" || role === "owner";
        if (isPrivileged && restAuth.networkId && restAuth.tokenId) {
          observeLegacyChildInheritedUsage({
            tokenId: restAuth.tokenId,
            networkId: effectiveNetId,
            surface: "rest",
            action: "GET /api/host-supervisors",
            inheritedRole: role,
            suggestedCapability: "node_lifecycle",
          });
        }
      } else {
        // Network-token caller (no user) — treat as privileged within its network
        isPrivileged = true;
      }

      // #973 — the daemon's self-reported runtime version. Nodes already send
      // `version` in report_status (agent-node/src/cli.ts writes AGENT_NODE_VERSION)
      // and the Hub stores it on the session row — that is why /api/status shows it.
      // `nodes` has no version column, so read the daemon's newest session row.
      // Absent stays absent: a daemon that never reported must read as "unknown",
      // never as a made-up version.
      const sqlRows = hostSupervisorIdentityRows(`SELECT n.node_id, n.alias, n.hostname, n.network_id, n.owner_user_id,
          n.runtimes_supported, n.allowed_secret_keys,
          n.created_at, n.updated_at, n.config_snapshot,
          (SELECT s.version FROM sessions s
             WHERE s.network_id = n.network_id AND s.node_id = n.node_id
             ORDER BY s.updated_at DESC LIMIT 1) AS reported_version
        FROM nodes n WHERE n.network_id = ?1 ORDER BY n.updated_at DESC`, [effectiveNetId]);

      const nowMs = Date.now();
      // 心跳周期是 3 分钟（agent-node/src/cli.ts 的 report_status 定时器），
      // 窗口必须大于它，否则每次心跳后的 60s~180s 之间必然抖成 offline
      // （通信评审牛 #1279 独审④）。取 5min，与仓内既有 stale 口径一致。
      const ONLINE_MS = 5 * 60_000;
      const daemons = sqlRows
        .map(r => {
          let snapRole: string | null = null;
          // #1353 Fix ② — surface daemon self-reported create-node
          // capability so dashboard's "选服务器" picker can filter or
          // dim broken daemons instead of listing them as online.
          // Fix ① (hub-side dispatch gate, PR #1510) refuses the
          // request but the picker still lists the daemon and the user
          // finds out only after clicking. Exposing the fact one layer
          // earlier lets the picker never surface the daemon in the
          // first place.
          //
          // 🔴 Pre-#1371 daemons don't report either field. Leave the
          // response keys UNDEFINED in that case (not `false`, not
          // `null`) — mirrors the Fix ① rule "known-blocked, NOT
          // unknown-treated-as-blocked". Emitting a fabricated `false`
          // would silently start dimming every daemon that hasn't
          // upgraded past preview.55.
          let snapCanCreate: boolean | undefined;
          let snapAdoptCapable: boolean | undefined;
          let snapAdoptionDiscovery = false;
          let snapBlockedReason: string | undefined;
          // #1545 —— 见 report_status schema 里 create_capability_observed_ms_ago 的注释:
          // 上报侧**故意收得宽**(无 int/min/max,免得一个诊断字段能让整份 report 被拒),
          // 消毒放在这里。非有限数、负数、超过 1 年的一律当作「没报」——
          // 🔴 不是 clamp 成边界值:clamp 会把一个坏值变成一个**看起来正常的年龄**,
          //    而这一格存在的全部意义就是让人分辨新鲜和陈旧。
          let snapObservedMsAgo: number | undefined;
          let snapReadiness: ReturnType<typeof sanitizeRuntimeReadiness>;
          let snapRuntimeInstallCap: ReturnType<typeof sanitizeRuntimeInstallCapability> = {};
          let snapWindowsBoundaries: ReturnType<typeof sanitizeWindowsRuntimeBoundaryCapabilities> = {};
          // #4495 —— 源能力,只在 daemon 真的按契约上报时才有键。
          const snapCaps: Record<string, string> = {};
          if (r.config_snapshot) {
            try {
              const parsed = typeof r.config_snapshot === "string" ? JSON.parse(r.config_snapshot) : r.config_snapshot;
              snapRole = typeof parsed?.role === "string" ? parsed.role : null;
              snapRuntimeInstallCap = sanitizeRuntimeInstallCapability(parsed);
              snapWindowsBoundaries = sanitizeWindowsRuntimeBoundaryCapabilities(parsed);
              const caps = parsed?.daemon_capabilities;
              if (typeof caps?.adopt_capable === "boolean") snapAdoptCapable = caps.adopt_capable;
              if (snapshotReportsAdoptionDiscovery(parsed)) snapAdoptionDiscovery = true;
              if (caps && typeof caps.can_create_nodes === "boolean") {
                snapCanCreate = caps.can_create_nodes;
              }
              if (caps && typeof caps.create_nodes_blocked_reason === "string"
                  && caps.create_nodes_blocked_reason.length > 0) {
                snapBlockedReason = caps.create_nodes_blocked_reason;
              }
              const rawAge = caps?.create_capability_observed_ms_ago;
              if (typeof rawAge === "number" && Number.isFinite(rawAge)
                  && rawAge >= 0 && rawAge <= 365 * 24 * 60 * 60 * 1000) {
                snapObservedMsAgo = rawAge;
              }
              // #622 —— 逐 runtime 就绪度;旧 daemon 不报 ⇒ undefined ⇒ 响应里没有这个键。
              snapReadiness = sanitizeRuntimeReadiness(caps?.runtime_readiness);
              // #4495 —— 这五条以前**只存在 nodes.config_snapshot 里,没有任何 REST 出口**:
              // 客户端想知道「这台 daemon 能不能列已有项目 / 复用已有 Session」只能靠猜
              // (app 里 NodeSourcePalette 干脆写死 hasProjectCreateCapability: true)。
              // 现在按精确能力值投影出来;没报 / 报的值不认识 ⇒ 键不出现(与 can_create_nodes 同一套兼容口径)。
              for (const [key, want] of [
                ["provider_reachability", PROVIDER_REACHABILITY],
                ["source_directory_read", SOURCE_DIRECTORY_CAPABILITY],
                ["project_new_session", PROJECT_CREATE_CAPABILITY],
                ["session_attach", SESSION_ATTACH_CAPABILITY],
                ["source_fork_transport", SOURCE_FORK_CAPABILITY],
                ["source_node_delivery", SOURCE_DELIVERY_CAPABILITY],
              ] as const) {
                const v = (caps as Record<string, unknown> | undefined)?.[key];
                if (typeof v === "string" && v === want) snapCaps[key] = v;
              }
            } catch { /* malformed */ }
          }
          return { row: r, role: snapRole, canCreate: snapCanCreate, blockedReason: snapBlockedReason,
            observedMsAgo: snapObservedMsAgo, readiness: snapReadiness, runtimeInstallCap: snapRuntimeInstallCap,
            windowsBoundaries: snapWindowsBoundaries,
            adoptCapable: snapAdoptCapable, adoptionDiscovery: snapAdoptionDiscovery, caps: snapCaps };
        })
        .filter(({ role }) => role === "host_supervisor")
        .map(({ row: r, canCreate, blockedReason, observedMsAgo, readiness, runtimeInstallCap, windowsBoundaries, adoptCapable, adoptionDiscovery, caps }) => {
          let online = false;
          let lastSeenAt: string | null = null;
          if (r.session_last_seen) {
            lastSeenAt = r.session_last_seen;
            const t = parseDbTimestampMs(r.session_last_seen);
            if (!isNaN(t)) online = (nowMs - t) <= ONLINE_MS;
          }
          let runtimes: string[] = [];
          let secrets: string[] = [];
          try {
            if (r.runtimes_supported) {
              const parsed = JSON.parse(r.runtimes_supported);
              runtimes = Array.isArray(parsed) ? parsed.filter((s: unknown) => typeof s === "string") : [];
            }
          } catch {}
          try {
            if (r.allowed_secret_keys) {
              const parsed = JSON.parse(r.allowed_secret_keys);
              secrets = Array.isArray(parsed) ? parsed.filter((s: unknown) => typeof s === "string") : [];
            }
          } catch {}
          const telemetry: Record<string, unknown> = {
            alert_level: online ? "green" : "gray",
          };
          if (isPrivileged) {
            telemetry.cpu_cores = r.session_cpu_cores ?? null;
            telemetry.mem_gb = r.session_mem_total_gb ?? null;
            telemetry.ip_internal = r.session_ip ?? null;
          }
          const out: Record<string, unknown> = {
            daemon_node_id: r.node_id,
            alias: r.alias,
            hostname: r.hostname,
            online,
            last_seen_at: lastSeenAt,
            runtimes_supported: runtimes,
            allowed_secret_keys: secrets,
            host_telemetry: telemetry,
            // #4495 —— 没上报就不出现这些键（与 can_create_nodes 的「不是 false,是 undefined」同一口径）。
            ...caps,
          };
          // #973 — only when the daemon actually reported one (see the SQL comment).
          const reportedVersion = (r as unknown as { reported_version?: string | null }).reported_version;
          if (typeof reportedVersion === "string" && reportedVersion) out.agent_node_version = reportedVersion;
          if (lifecycleUser && typeof adoptCapable === "boolean") {
            // Do not reveal even the new capability for a node the user cannot read.
            const visibleParams: any[] = [r.node_id];
            const visibleSql = addAgentNetworkScope("SELECT node_id FROM nodes WHERE node_id=?1", visibleParams, restScope, { alias: "alias", nodeId: "node_id" });
            if (db.get(visibleSql, ...visibleParams)) {
              out.adopt_capable = adoptCapable;
              if (adoptionDiscovery) out.adoption_discovery = true;
            }
          }
          // #1353 Fix ② — only emit the two capability keys when the
          // daemon actually reported them. Undefined vs. false is a
          // real distinction here (see Fix ② comment above).
          if (daemonUnreachable({ node_id: r.node_id, network_id: effectiveNetId, alias: r.alias }, canCreate)) {
            out.can_create_nodes = false;
            out.create_nodes_blocked_reason = "daemon_unreachable";
          } else if (typeof canCreate === "boolean") {
            out.can_create_nodes = canCreate;
            // Blocked reason only meaningful when blocked. Some legacy
            // shapes could carry a reason without can_create_nodes=false
            // (defensive fallback in Fix ①); mirror the same choice —
            // don't confuse consumers with a reason on a healthy daemon.
            if (canCreate === false && blockedReason) {
              out.create_nodes_blocked_reason = blockedReason;
            }
            // #1545 —— 只在 daemon 真的报了这一格时才出现。
            // 🔴 缺席**不能**当成 0:那等于替一个从不重算的旧 daemon 宣称
            //    「这是刚测的」,正好朝「没问题」方向说谎。缺席就让它缺席,
            //    读的人据此说「年龄未知」(与 can_create_nodes 本身
            //    undefined-vs-false 的处理同一条规矩,见上面 #1353 Fix ②)。
            //
            // 语义:该能力值是在**这份 report 发出前 N 毫秒**测得的。
            // 绝对年龄 = (now - last_seen_at) + create_capability_observed_ms_ago。
            // 用节点自己的钟只量了「多久以前」,绝对时间全部由 hub 的钟出。
            if (typeof observedMsAgo === "number") {
              out.create_capability_observed_ms_ago = observedMsAgo;
            }
          }
          // #622 —— 逐 runtime 实测就绪度(CLI / 登录存在性 / 网络 / codex 共享登录数)。
          // 只在 daemon 真的报了时出现;**不影响** can_create_nodes(旧 app 依赖它的语义)。
          // 内容不含路径与凭据(上报侧只发存在性 + 版本号 + 通用修法),所以不按角色脱敏。
          if (readiness) out.runtime_readiness = readiness;
          // #6197 —— daemon 一键安装 CLI 能力（老 daemon 不报则不输出键）。
          if (runtimeInstallCap.runtime_install_capable !== undefined) {
            out.runtime_install_capable = runtimeInstallCap.runtime_install_capable;
          }
          if (runtimeInstallCap.installable_runtimes !== undefined) {
            out.installable_runtimes = runtimeInstallCap.installable_runtimes;
          }
          // #6238 —— 原生 Windows 宿主机平台与结构化运行时边界（不含路径与凭据，老 daemon / 非 Windows 不报则不输出键）。
          if (windowsBoundaries.host_platform !== undefined) {
            out.host_platform = windowsBoundaries.host_platform;
          }
          if (windowsBoundaries.windows_runtime_boundaries !== undefined) {
            out.windows_runtime_boundaries = windowsBoundaries.windows_runtime_boundaries;
          }
          // app「新建节点」确认页的默认工作目录根。出现即表示该 daemon 认 node_spec.workdir;
          // 缺席(老 daemon / 老 hub 的 zod 剥掉了它)时 app 藏起那一行、不发 workdir。
          // 🔴 它是那台机器的家目录路径 —— 与 ip_internal 同级,只给 admin/owner。
          if (isPrivileged) {
            const workdirRoot = daemonDefaultWorkdirRoot(r.config_snapshot);
            if (workdirRoot) out.default_workdir_root = workdirRoot;
          }
          return out;
        });
      return withCors(req, Response.json({ ok: true, daemons, count: daemons.length }));
    }

    if (url.pathname === "/api/nodes") {
      const nodeId = url.searchParams.get("node_id")?.trim() || null;
      const alias = url.searchParams.get("alias")?.trim() || null;
      // #5367: only opt-in lists omit catalogs. Detail callers need model/agent choices.
      const light = isLightNodeList(req.method, url.searchParams);
      // `config_snapshot` SELECTed ONLY to extract the daemon `role` field
      // for dashboard discovery — full snapshot is NOT broadcast (would
      // re-introduce the #312 SELECT * fragility). Mapping step pulls
      // `role` out then drops `config_snapshot` from the response row.
      // RFC-027 PR2 dashboard prereq: lifecycle_state is needed
      // client-side to drive the ⋮ menu (active → "停止/删除";
      // stopped → "重启/删除"). Hub schema gained the column at PR1
      // (#345) but /api/nodes never SELECTed it. Following #312
      // "explicit SELECT" discipline — extend the projection here,
      // do NOT switch to SELECT *.
      // #462: avatar_url added to the projection so custom avatars are
      // cross-device (dashboard hydrates from here; localStorage was the
      // only store before). Nullable — null means "use default set".
      let sql = `SELECT node_id, node_name, alias, runtime, model,
                        config_path, channels, server, hostname,
                        network_id, created_at, updated_at,
                        config_snapshot, lifecycle_state, avatar_url,
                        display_name, team, tags, description, attrs_revision, permission_mode, owner_user_id,
                        department_id, peer_allowlist, tool_allowlist, rest_allowlist, inbox_allowlist,
                        created_by_node_id, created_by_node_alias, created_by_grant_by
                 FROM nodes WHERE 1=1`;
      const params: any[] = [];
      sql = addAgentNetworkScope(sql, params, restScope, { alias: "alias", nodeId: "node_id" });
      if (nodeId) { sql += ` AND node_id = ?${params.length + 1}`; params.push(nodeId); }
      if (alias) { sql += ` AND alias = ?${params.length + 1}`; params.push(alias); }
      sql += " ORDER BY updated_at DESC";
      const rawRows = db.all<Record<string, any>>(sql, ...params);
      // #6176: short-circuit on misses / unauthorized cross-network single-node lookups
      // so we never execute full-network auxiliary scans for an empty result set.
      if (rawRows.length === 0) {
        const payload = { ok: true, nodes: [], count: 0 };
        return withCors(req, req.method === "GET" ? conditionalJson(req, payload, { cache: false }) : Response.json(payload));
      }
      // #1511 —— 「能不能替你重启」必须在客户端保存密钥前就说清楚：
      //   path='restart_node'   被 created-daemon 监督，exit-75 会被自动拉起
      //   path='stop_then_start' 是 adopt 来的节点：restart_node 明确拒绝，但 daemon 仍能 Stop→Start
      //   path='manual'         没人管它，必须上机
      // in_flight 用与 stop_node / restart_node 同一份 SQL（node-in-flight-tasks.ts），
      // 否则会出现「客户端说空闲、一点就被拒」。
      // 批量化：daemon 创建记录与 adopt 绑定各一条 IN 查询取齐；在途计数只对
      // 非 manual 的节点现算（绝大多数节点没有绑定 ⇒ 一次都不查）。
      const createdIds = new Map<string, string>();
      const bindingIds = new Map<string, string>();
      const wanted = rawRows.filter((r) => typeof r.node_id === "string");
      if (wanted.length) {
        const placeholders = wanted.map((_, i) => `?${i + 1}`).join(",");
        // createdDaemon 的键是 `cr_` + node_id 去掉 `node_`；一次 IN 取回。
        const crKeys = wanted.filter((r) => String(r.node_id).startsWith("node_")).map((r) => `cr_${String(r.node_id).slice(5)}`);
        if (crKeys.length) {
          const ph = crKeys.map((_, i) => `?${i + 1}`).join(",");
          for (const row of db.all<{ request_id: string; daemon_node_id: string }>(
            `SELECT request_id, daemon_node_id FROM node_create_requests WHERE request_id IN (${ph})`, ...crKeys,
          )) createdIds.set(`node_${row.request_id.slice(3)}`, row.daemon_node_id);
        }
        for (const row of db.all<{ node_id: string; daemon_node_id: string }>(
          `SELECT node_id, daemon_node_id FROM node_daemon_bindings WHERE status = 'active' AND node_id IN (${placeholders})`,
          ...wanted.map((r) => r.node_id),
        )) bindingIds.set(row.node_id, row.daemon_node_id);
      }
      const restartReadiness = (nodeId: string, alias: string | null, networkId: string | null, role: string | null, lifecycle: string | null) => {
        const supervised = createdIds.has(nodeId) || role === "host_supervisor";
        const adopted = !supervised && bindingIds.has(nodeId);
        const path = supervised ? "restart_node" : adopted ? "stop_then_start" : "manual";
        // 手动节点不需要在途计数：算出来也用不上，白查一次。
        const inFlight = path === "manual" || !alias ? 0 : countInFlightTasks(alias, networkId);
        const blockedByInFlight = lifecycle === "active" && inFlight > 0;
        return { path, in_flight: inFlight, can_restart_now: path !== "manual" && !blockedByInFlight };
      };
      // #1510 —— 节点的 transport 记在 sessions 行上（report_status 每次上报刷新）。
      // 逐行查就是 N 次查询，所以先把 wanted 里所有 id / alias 一次取回、按 updated_at 倒序，
      // 每个节点只认最新那条（与 transportOf() 的取法一致：node_id 或 alias 命中）。
      const wantedIds = new Set<string>(wanted.map((r) => String(r.node_id)));
      const transportByKey = new Map<string, string | null>();
      const aliasTransport = new Map<string, string | null>();
      // #3294 —— 与 transport 同一批行里取 build_commit（同一个键、同一套兜底顺序）。
      const buildByKey = new Map<string, string | null>();
      const aliasBuild = new Map<string, string | null>();
      if (wanted.length) {
        // 🔴 编号参数不能复用：`?1..?n` 出现两次，而实参给了 2n 个 ——
        // SQLite 只认得 n 个绑定位置，多出来的直接抛错，整条 GET /api/nodes 变 500。
        // （#3214 首版就这么写的；CI 上三条互不相干的 workflow 同时红，
        //   共同点只有一个：它们都要先 `GET /api/nodes` 把 alias 解析成 node_id。）
        // 正确做法是第二组参数从 n+1 开始编号。
        const ids = wanted.map((r) => String(r.node_id));
        const phA = ids.map((_, i) => `?${i + 1}`).join(",");
        const phB = ids.map((_, i) => `?${ids.length + i + 1}`).join(",");
        for (const row of db.all<{ node_id: string | null; alias: string | null; network_id: string | null; env_transport: string | null; build_commit: string | null }>(
          `SELECT node_id, alias, network_id, env_transport, build_commit FROM sessions
            WHERE node_id IN (${phA}) OR alias IN (${phB})
            ORDER BY updated_at DESC`,
          ...ids, ...ids,
        )) {
          if (row.node_id && wantedIds.has(row.node_id) && !transportByKey.has(row.node_id)) transportByKey.set(row.node_id, row.env_transport);
          if (row.node_id && wantedIds.has(row.node_id) && !buildByKey.has(row.node_id)) buildByKey.set(row.node_id, row.build_commit ?? null);
          // alias 只在**同一网络**内兜底：不同网络可以有同名 alias，
          // 跨网络命中会把 A 网的 transport 显示成 B 网那台 —— 这一格是给人做安全决策用的，
          // 宁可显示 null（未知）也不能显示错的值。
          if (row.alias && row.network_id && wantedIds.has(row.alias)) {
            const key = `${row.network_id}|${row.alias}`;
            if (!aliasTransport.has(key)) aliasTransport.set(key, row.env_transport);
            if (!aliasBuild.has(key)) aliasBuild.set(key, row.build_commit ?? null);
          }
        }
      }
      const envTransportOf = (nodeId: string, alias: string | null, networkId: string | null): string | null => {
        const direct = transportByKey.get(nodeId);
        if (direct !== undefined) return direct;
        if (!networkId) return null;
        // 兜底顺序与 transportOf() 一致：sessions 行的 alias 可能等于**节点 id**
        // （老注册路径就是这样），也可能等于**人给的 alias**。两种都要试，且都带网络。
        const byId = aliasTransport.get(`${networkId}|${nodeId}`);
        if (byId !== undefined) return byId;
        return alias ? aliasTransport.get(`${networkId}|${alias}`) ?? null : null;
      };
      // #3294 —— 与 envTransportOf 同构：先按 node_id，再按 (network, node_id)，最后按 (network, alias)。
      const buildCommitOf = (nodeId: string, alias: string | null, networkId: string | null): string | null => {
        const direct = buildByKey.get(nodeId);
        if (direct !== undefined) return direct;
        if (!networkId) return null;
        const byId = aliasBuild.get(`${networkId}|${nodeId}`);
        if (byId !== undefined) return byId;
        return alias ? aliasBuild.get(`${networkId}|${alias}`) ?? null : null;
      };
      // Add a single new field `role: string | null` per row, extracted from
      // config_snapshot JSON. Daemon nodes that posted role='host_supervisor'
      // via report_status surface here; dashboard uses this for daemon
      // discovery (replacing the prior `node_daemon_` prefix heuristic).
      // RFC-026 P1 P2 §9 will supersede this REST proxy with the
      // `list_host_supervisors` MCP tool.
      // app#196 —— 哪些节点能走 stop_node / restart_node / delete_node。
      //
      // 背景:那三个工具的 schema 是 `regex(/^node_[a-z0-9_-]+$/)`,而节点 id 有两种:
      //   node_xxxx  daemon 建出来的子节点(+ daemon 自己)
      //   n_xxxx     人手工 `anet node start` 起的
      // 2026-08-28 对生产 hub 实测:218 个节点里 **207 个是 n_**,
      // 在桌面端点「停止」只会看到一段 zod 正则原文。
      //
      // 🔴 这不是「正则写窄了」——那三个工具的做法是**让那台机器上的 daemon 去停它
      //    自己建的子进程**。手工起的节点没有 daemon 可问,放宽正则只会把失败推到更深处。
      //
      // 所以这里给出一个显式标志,**让前端不必靠 id 前缀去猜**。判据不是前缀,
      // 是 node_create_requests 里真的有对应的创建记录 ——
      // 子节点 id 由 request_id 确定性推导:`node_${request_id.replace(/^cr_/,"")}`
      // (2026-08-28 用真实一对验过:cr_59723b24-… → node_59723b24-…)。
      // #6176: scope auxiliary lifecycle lookups to matched node_ids on single-node queries
      // (and small result sets) so ?node_id=... / ?alias=... never scan full-network tables.
      const scopedNodeIds = (nodeId || alias || wanted.length <= 200) ? wanted.map((r) => String(r.node_id)) : null;
      const controllable = (() => {
        try {
          let crRows: Array<Record<string, any>> = [];
          if (scopedNodeIds) {
            const scopedCrKeys = scopedNodeIds.filter((id) => id.startsWith("node_")).map((id) => `cr_${id.slice(5)}`);
            if (scopedCrKeys.length > 0) {
              const crParams: any[] = [];
              let crSql = "SELECT request_id, daemon_node_id FROM node_create_requests WHERE 1=1";
              crSql = addNetworkScope(crSql, crParams, restScope);
              const ph = scopedCrKeys.map((_, i) => `?${crParams.length + i + 1}`).join(",");
              crSql += ` AND request_id IN (${ph})`;
              crParams.push(...scopedCrKeys);
              crRows = db.all<Record<string, any>>(crSql, ...crParams);
            }
          } else {
            const crParams: any[] = [];
            let crSql = "SELECT request_id, daemon_node_id FROM node_create_requests WHERE 1=1";
            crSql = addNetworkScope(crSql, crParams, restScope);
            crRows = db.all<Record<string, any>>(crSql, ...crParams);
          }
          const bindingParams: any[] = [];
          let bindingSql = addNetworkScope("SELECT node_id,daemon_node_id FROM node_daemon_bindings WHERE status='active'", bindingParams, restScope);
          if (scopedNodeIds) {
            const ph = scopedNodeIds.map((_, i) => `?${bindingParams.length + i + 1}`).join(",");
            bindingSql += ` AND node_id IN (${ph})`;
            bindingParams.push(...scopedNodeIds);
          }
          return buildControllableMap(crRows,
            db.all<{ node_id: string; daemon_node_id: string }>(bindingSql, ...bindingParams));
        } catch {
          // 表不存在/查询失败 ⇒ 全部按不可控处理,不让这一格拖垮整个列表
          return new Map<string, string>();
        }
      })();

      // #5975 防孤儿：批量补齐创建者节点的最新 alias 与人类授权人用户名（0 N+1，空集不发查询）。
      const creatorAliasMap = new Map<string, string>();
      const grantorNameMap = new Map<string, string>();
      const creatorIds = [...new Set(rawRows.map((r) => r.created_by_node_id).filter((x): x is string => typeof x === "string" && x.length > 0))];
      if (creatorIds.length > 0) {
        const ph = creatorIds.map((_, i) => `?${i + 1}`).join(",");
        for (const row of db.all<{ node_id: string; alias: string | null }>(
          `SELECT node_id, alias FROM nodes WHERE node_id IN (${ph})`,
          ...creatorIds,
        )) {
          if (row.alias) creatorAliasMap.set(row.node_id, row.alias);
        }
      }
      if (!restAuth?.networkId) {
        const grantorIds = [...new Set(rawRows.map((r) => r.created_by_grant_by).filter((x): x is string => typeof x === "string" && x.length > 0))];
        if (grantorIds.length > 0) {
          const ph = grantorIds.map((_, i) => `?${i + 1}`).join(",");
          for (const row of db.all<{ user_id: string; username: string | null }>(
            `SELECT user_id, username FROM users WHERE user_id IN (${ph})`,
            ...grantorIds,
          )) {
            if (row.username) grantorNameMap.set(row.user_id, row.username);
          }
        }
      }

      // RFC-041(#489):调用者能不能改这个节点的权限模式 —— 与 PUT /api/nodes/:id/permission-mode 同一判据
      // (节点主人、网络 owner / admin、Hub 管理员及 #5975 授权人;只给用户令牌)。客户端据此决定显示「权限」一行,不自己推导规则。
      const netRoles = new Map<string, string | null>();
      const canSetPermissionMode = (r: Record<string, any>): boolean => {
        if (!restAuth || restAuth.networkId) return false;
        if (isAdmin || (r.owner_user_id && r.owner_user_id === restAuth.userId)) return true;
        if (!r.network_id) return false;
        if (!netRoles.has(r.network_id)) netRoles.set(r.network_id, restCallerNetworkRole(restAuth, r.network_id));
        const role = netRoles.get(r.network_id) ?? null;
        if (isActiveGrantorHuman(restAuth, r.created_by_grant_by, role, isAdmin)) return true;
        return role === "owner" || role === "admin";
      };
      // #5867: Secret key names (such as missing_secret_keys after an exit-75 restart) are strictly
      // owner/admin-only — regular members, viewers, and node tokens never receive them.
      const callerIsHuman = restAuth ? isHumanToken(restAuth.tokenId) : false;
      const canViewSecretMeta = (r: Record<string, any>): boolean => {
        if (!restAuth || restAuth.networkId || !callerIsHuman) return false;
        if (isAdmin) return true;
        if (!r.network_id) return false;
        if (!netRoles.has(r.network_id)) netRoles.set(r.network_id, restCallerNetworkRole(restAuth, r.network_id));
        const role = netRoles.get(r.network_id);
        return role === "owner" || role === "admin";
      };
      const management = lifecycleUser ? lifecycleProjections(restScope, scopedNodeIds ?? undefined) : null;
      // #5125 —— 逐行判定「这个人能不能看这台节点的工作目录」。
      // 口径比 canUserManageNode 更严：那一层是「不额外拦没有授权的人」，这里必须**默认拒绝**——
      //   owner/admin ⇒ 可见；有 network 级 manage_nodes 授权 ⇒ 可见；
      //   有部门授权 ⇒ 仅本人管辖子树（含子部门）可见；
      //   其余（含普通成员、节点令牌）⇒ forbidden。
      // 角色/范围按网络缓存一次（列表可能上千行）。
      const workdirRoleCache = new Map<string, string | null>();
      const workdirScopeCache = new Map<string, { kind: "global" } | { kind: "departments"; deptIds: Set<string> }>();
      const workdirLedCache = new Map<string, Set<string>>();
      const canViewWorkdirFor = (networkId: string | null, departmentId: string | null): boolean => {
        if (!restAuth?.userId || restAuth.networkId) return false;
        const netId = networkId;
        if (!netId) return false;
        if (isAdmin) return true;
        if (!workdirRoleCache.has(netId)) workdirRoleCache.set(netId, restCallerNetworkRole(restAuth, netId));
        const role = workdirRoleCache.get(netId);
        if (role === "owner") return true;
        if (!workdirScopeCache.has(netId)) workdirScopeCache.set(netId, userManageScope(netId, restAuth.userId));
        const scope = workdirScopeCache.get(netId)!;
        if (scope.kind === "global") return true;
        // 默认管理员（没有部门授权）看全部；被授了「仅某部门」的管理员按下面的部门集合收窄。
        if (role === "admin" && scope.deptIds.size === 0) return true;
        // 允许集合 = 被授的部门子树 ∪ 本人**负责**的部门子树（部门负责人的管辖不写在 user_grants 里）
        if (!workdirLedCache.has(netId)) workdirLedCache.set(netId, new Set(managedDepartmentIds(netId, restAuth.userId)));
        const allowed = new Set<string>([...scope.deptIds, ...workdirLedCache.get(netId)!]);
        if (allowed.size === 0) return false;                // 既没有授权也不负责任何部门 ⇒ 不可见
        if (!departmentId) return false;                     // 无部门节点只归 owner/admin
        return allowed.has(departmentId);
      };
      const nodesVisCaller = modelVisibilityCallerFromAuth(restAuth);
      const nodesVisResolver = createModelVisibilityResolver({
        networkIds: rawRows.map((r) => r.network_id),
        caller: nodesVisCaller,
      });
      const rows = rawRows.map(r => {
        let role: string | null = null;
        const canViewWorkdir = (row: Record<string, any>) => canViewWorkdirFor(row.network_id ?? null, row.department_id ?? null);
        // config_snapshot 解析结果（#5125 的 workdir 也从这里读；解析失败 = 没上报）
        let parsedSnapshot: any = null;
        // #2293（admin 2026-10-25）—— 节点自报的 OpenCode V2 模型 id 清单（`provider/model` 字符串数组）。
        // 客户端在**没有 daemon 绑定**时用它当建议列表。读法同 role：快照可能是文本或对象；
        // 解析失败/形状不对 = 这一格没有（null），不影响整行。
        let opencodeCatalog: string[] | null = null;
        // null = daemon 没报采集时刻（不是「很久以前」，也不是「刚刚」）
        let opencodeCatalogSeenAt: string | null = null;
        let opencodeCatalogVariants: string[] | null = null;
        let opencodeGeneration: "v1" | "v2" | null = null;
        let opencodeMode: string | null = null;
        let opencodeServer: string | null = null;
        // 2026-11-10 —— 起这台节点的 anet CLI 版本。**声明在 `if (snap)` 外面**：
        // 下面的投影对每一行都会求值，块内 `let` 会让部署后的 /api/nodes 直接抛
        // "launchedByCliVersion is not defined"（#4150-Build 的 opencodeAgents 踩过同一次）。
        // null = 节点没报（老节点 / 不是 CLI 起的，如 daemon adopt 出来的子节点）。
        let launchedByCliVersion: string | null = null;
        const snap = r.config_snapshot;
        // #4150-Build — declared outside the `if (snap)` block: the projection below is
        // evaluated for every row, and a block-scoped `let` here made /api/nodes throw
        // "opencodeAgents is not defined" on the deployed hub.
        let opencodeAgents: string[] | null = null;
        let opencodeAgentsSeenAt: string | null = null;
        let opencodeAgentCurrent: string | null = null;
        // 与 GET /api/nodes/:id/config 保持同一口径：列表里也要能读到「能不能切 agent」，
        // 否则两个端点对同一台节点会给出不一致的能力结论。
        let opencodeAgentConfigCapable = false;
        if (snap) {
          let parsed: any = null;
          try { parsed = typeof snap === "string" ? JSON.parse(snap) : snap; }
          catch { parsed = null; }
          parsedSnapshot = parsed;
          role = parsed?.role ?? null;
          const raw = parsed?.opencode_catalog;
          if (Array.isArray(raw) && raw.every((m: unknown) => typeof m === "string" && m.length <= 400)) {
            // Keep the validated length for catalog_state even when omitting the array.
            opencodeCatalog = light ? raw : raw.slice(0, 400);
            // #3144 —— 目录是**快照**：51 个模型是刚才采集的还是三周前的，
            // 读的人此前分不出（`last_seen_at` 是节点心跳，不是采集时刻）。
            // 这里只做**投影**：daemon 报了 `opencode_catalog_seen_at` 就带出来，
            // 没报就是 null（显式三态，不塌成「很久以前」也不塌成「刚刚」）。
            const seen = parsed?.opencode_catalog_seen_at;
            opencodeCatalogSeenAt =
              typeof seen === "string" && seen.length > 0 && seen.length <= 40 ? seen : null;
            // admin 2026-11-11 —— 每个模型的思考档位（`provider/model=a,b,c`），只做投影。
            const rawVariants = parsed?.opencode_catalog_variants;
            if (!light && Array.isArray(rawVariants) && rawVariants.every((v: unknown) => typeof v === "string" && v.length <= 600)) {
              opencodeCatalogVariants = rawVariants.slice(0, 400);
            }
          }
          // #2293 —— 客户端「Runtime · V2」和「OpenCode Server」两行要的正是快照里这三格标量。
          // PR #1092 之前从 `node.config_snapshot` 读，但这个端点**刻意不带整个快照**
          // （见上方 #312 注释）⇒ 真机上两行是空的/整行不出现。这里只放三个标量出来，
          // 仍不暴露 flags 里的其它内容，更不暴露任何凭据。
          // #4150-Build — agents this node's server exposes; [] means none configured.
          const rawAgents = parsed?.opencode_agents;
          if (Array.isArray(rawAgents) && rawAgents.every((a: unknown) => typeof a === "string" && a.length <= 200)) {
            if (!light) opencodeAgents = rawAgents.slice(0, 200);
            const seenAgents = parsed?.opencode_agents_seen_at;
            opencodeAgentsSeenAt = typeof seenAgents === "string" && seenAgents.length > 0 && seenAgents.length <= 40 ? seenAgents : null;
          }
          const rawAgentCurrent = parsed?.opencode_agent_current;
          if (typeof rawAgentCurrent === "string" && rawAgentCurrent.length > 0 && rawAgentCurrent.length <= 200) {
            opencodeAgentCurrent = rawAgentCurrent;
          }
          opencodeAgentConfigCapable = parsed?.opencode_agent_config_capable === true;
          const flags = parsed?.flags;
          if (flags?.opencodeGeneration === "v1" || flags?.opencodeGeneration === "v2") opencodeGeneration = flags.opencodeGeneration;
          if (typeof flags?.opencodeMode === "string" && flags.opencodeMode.length <= 32) opencodeMode = flags.opencodeMode;
          if (typeof parsed?.opencode_server === "string" && parsed.opencode_server.length <= 200) opencodeServer = parsed.opencode_server;
          // 2026-11-10 —— 只做投影：节点报了就给出来，没报就是 null（两种成因见上面的注释）。
          // 形状再校验一遍：schema 那层已经限了 64 字符，但库里的历史行不受 schema 管。
          const rawLaunchedBy = parsed?.launched_by_cli_version;
          if (typeof rawLaunchedBy === "string" && rawLaunchedBy.length > 0 && rawLaunchedBy.length <= 64) {
            launchedByCliVersion = rawLaunchedBy;
          }
        }
        // #2969 —— 两张白名单原来**只能写不能读**（PUT 有了，GET 里没有），
        // 客户端因此做不出「当前设置」这一屏。这里把原始列解构出来，下面换成解析后的数组。
        const { config_snapshot, owner_user_id, peer_allowlist, tool_allowlist, rest_allowlist, inbox_allowlist, ...rest } = r;
        // `tags` is stored as JSON text; hand the dashboard a real array so
        // it can map() without a guard, and normalise legacy/absent values
        // to [] rather than null. attrs_revision is normalised to a number
        // so pre-migration rows (NULL) read as 0.
        // #4976 —— 目录的**显式四态**。此前只有 `opencode_catalog: null` 一个信号，
        // 客户端无法区分「还在采集」和「这台节点永远不会有」，于是永久停在「正在读取…」。
        //   reported           有目录（非空）
        //   reported_empty     报了但是空数组（真·没有可用模型）
        //   not_reported       OpenCode 运行时但没报目录（采集失败/未采集 —— 可重试）
        //   unsupported_runtime  不是 OpenCode 运行时（codex / grok …）—— 不可能有目录，不该重试
        const nodeRuntime = String((r as any).runtime ?? "");
        const opencodeCatalogState: "reported" | "reported_empty" | "not_reported" | "unsupported_runtime" =
          Array.isArray(opencodeCatalog)
            ? (opencodeCatalog.length > 0 ? "reported" : "reported_empty")
            // 判「是不是 OpenCode 运行时」要宽进严出：
            //   · runtime 为空（老行 / 刚注册 / 长期离线）⇒ **不能判死**，落到 not_reported（可重试）；
            //   · runtime 是 opencode*，或报了代际 / opencode_server ⇒ not_reported；
            //   · 只有 runtime 非空且明确不是 opencode*（codex-cli / grok …）才 unsupported_runtime。
            // 判死的代价是客户端永远不给重试入口 —— 它其实可能是 OpenCode 节点，只是还没自报。
            : (nodeRuntime === "" || /^opencode/.test(nodeRuntime) || opencodeGeneration !== null || opencodeServer !== null)
              ? "not_reported"
              : "unsupported_runtime";
        // app#196 —— 显式告诉前端这个节点能不能走生命周期操作,以及该找哪个 daemon。
        // daemon 自己(role=host_supervisor)也能被 restart/stop,它的 id 同样是 node_ 前缀
        // 且在 node_create_requests 里没有记录,所以单独放行。
        const lifecycle_controllable = isLifecycleControllable(r.node_id, role, controllable);
        const hideNodeModel = nodesVisResolver.shouldHideNodeModel(r.node_id, r.network_id ?? null, owner_user_id ?? null);
        return {
          ...rest,
          ...(!restAuth?.networkId ? { owner_user_id: owner_user_id ?? null } : {}),
          ...(hideNodeModel ? { model: null } : {}),
          // #5125 —— fork 向导要显示「与源节点共用目录」。权限按 fork 那套逐行判定（不是整表一刀切）：
          // owner/admin 任意节点；部门负责人仅本管辖部门（含子部门）；其余（含节点令牌）一律 forbidden。
          ...workdirProjection(canViewWorkdir(r), readReportedWorkdir(parsedSnapshot)),
          // #6139 —— 只读 Git worktree 元数据（仅非空有效时透出，旧节点零额外字段；源仓库宿主机路径沿用 workdir 权限门）。
          ...sanitizeWorktreeMetadata(parsedSnapshot, { includeSourceRepo: canViewWorkdir(r) }),
          // #5332 —— 回合控制能力位：没上报 ⇒ null（客户端据此走白名单兜底，不要当成 false 的等价）
          turn_interrupt_capable: typeof parsedSnapshot?.turn_interrupt_capable === "boolean" ? parsedSnapshot.turn_interrupt_capable : null,
          turn_steer_capable: typeof parsedSnapshot?.turn_steer_capable === "boolean" ? parsedSnapshot.turn_steer_capable : null,
          // #5321 —— agy 模型清单 / 登录状态（只读投影；只对 antigravity 节点有意义，其它 runtime 为 null）
          agy_models: light ? undefined : (hideNodeModel ? null : (Array.isArray(parsedSnapshot?.agy_models)
            ? parsedSnapshot.agy_models.filter((m: unknown) => typeof m === "string" && m.length > 0 && m.length <= 200).slice(0, 200)
            : null)),
          agy_login_state: parsedSnapshot?.agy_login_state === "logged_in" || parsedSnapshot?.agy_login_state === "needs_login"
            ? parsedSnapshot.agy_login_state
            : (parsedSnapshot?.agy_login_state === "unknown" ? "unknown" : null),
          agy_login_capable: parsedSnapshot?.agy_login_capable === true ? true : null,
          agy_hot_model_capable: parsedSnapshot?.agy_hot_model_capable === true ? true : null,
          // #6135 (#6131 PR2) — Codex login capability, state, and Hub-re-masked account (present in both full and light=1).
          ...sanitizeCodexLoginProjection(parsedSnapshot),
          // Codex dynamic model catalog + per-model reasoning efforts + hot-config capability.
          ...(() => {
            const cat = projectCodexCatalog(parsedSnapshot, { light });
            if (!hideNodeModel) return cat;
            return {
              ...cat,
              ...(cat.codex_models !== undefined ? { codex_models: null } : {}),
              ...(cat.codex_model_efforts !== undefined ? { codex_model_efforts: null } : {}),
              ...(cat.codex_model_source !== undefined ? { codex_model_source: null } : {}),
            };
          })(),
          // #6022 —— agy 周额度与 5 小时剩余额度（严格白名单净化；非 agy 或老节点为 null）
          agy_quota: sanitizeAgyQuota(parsedSnapshot?.agy_quota),
          // #5937 / #6162 —— Codex 5 小时与周额度（严格白名单净化；needs_login / 非 codex / 老节点为 null；full 与 light=1 均保留）
          codex_quota: sanitizeCodexQuotaForSnapshot(parsedSnapshot),
          // #6174 / #6175 —— Grok 登录态、脱敏账号、动态模型目录、热切能力与额度双层脱敏投影（1:1 镜像 Codex）
          ...sanitizeGrokLoginProjection(parsedSnapshot),
          ...(() => {
            const cat = projectGrokCatalog(parsedSnapshot, { light, hideSwitches: hideNodeModel || !isGrokAcpRuntime(r.runtime) });
            if (!hideNodeModel) return cat;
            return {
              ...cat,
              ...(cat.grok_models !== undefined ? { grok_models: null } : {}),
              ...(cat.grok_model_efforts !== undefined ? { grok_model_efforts: null } : {}),
              ...(cat.grok_model_contexts !== undefined ? { grok_model_contexts: null } : {}),
            };
          })(),
          grok_quota: sanitizeGrokQuotaForSnapshot(parsedSnapshot),
          // #6046 —— 会话上下文与用量快照（严格白名单净化；纯计数无正文/凭据，老节点为 null；
          // context_usage 为跨运行时通用字段，opencode_usage 保留向后兼容）
          ...(() => {
            const ctxUsage = extractSanitizedContextUsage(parsedSnapshot);
            return { opencode_usage: ctxUsage, context_usage: ctxUsage };
          })(),
          // 「CLI 在等一个选项」：与 workdir **同一套权限**。
          // 2026-11-22 review：codex_trust / claude_trust 的真实文本常带目录路径
          //（"Do you trust the files in this folder? <path>"），而 excerpt 只做 token 脱敏、
          // 不认路径 ⇒ 不裁剪就等于把 workdir 要保护的那类信息从另一条路漏出去。
          // 先按最严口径收（views 不够 ⇒ null），等真机确认提示文本确实不含路径再考虑放开。
          prompt_pending: (() => {
            if (!canViewWorkdir(r)) return null;
            const ip = parsedSnapshot?.interactive_prompt;
            if (!ip || typeof ip !== "object") return null;
            const kind = typeof ip.kind === "string" ? ip.kind : null;
            const detectedAt = typeof ip.detected_at === "string" ? ip.detected_at : null;
            if (!kind || !detectedAt) return null;
            return { kind, excerpt: typeof ip.excerpt === "string" ? ip.excerpt : null, detected_at: detectedAt };
          })(),
          tags: parseStoredTags(r.tags),
          attrs_revision: Number(r.attrs_revision ?? 0),
          role,
          // #6197 —— host_supervisor 一键安装 CLI 能力透传（老 daemon 与普通节点不输出多余键）。
          ...(role === "host_supervisor" ? sanitizeRuntimeInstallCapability(parsedSnapshot) : {}),
          opencode_catalog: light ? undefined : (hideNodeModel ? null : opencodeCatalog),
          opencode_catalog_state: opencodeCatalogState,
          opencode_agents: light ? undefined : opencodeAgents,
          opencode_agent_current: opencodeAgentCurrent,
          opencode_agent_config_capable: opencodeAgentConfigCapable,
          opencode_agents_seen_at: opencodeAgentsSeenAt,
          // 见上：null 表示 daemon 未上报；非 null 是它自己给的采集时刻
          opencode_catalog_seen_at: opencodeCatalogSeenAt,
          opencode_catalog_variants: light ? undefined : (hideNodeModel ? null : opencodeCatalogVariants),
          opencode_generation: opencodeGeneration,
          opencode_mode: opencodeMode,
          opencode_server: opencodeServer,
          launched_by_cli_version: launchedByCliVersion,
          ...(() => {
            const unsupported = vaultGrantUnsupportedReason(parsedSnapshot);
            const rawDeliverable = parsedSnapshot?.secret_grants_deliverable_keys;
            const restricted = Array.isArray(rawDeliverable);
            const cleanedDeliverable = restricted
              ? [...new Set(rawDeliverable.filter((k: unknown) => typeof k === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(k)))].sort().slice(0, 64)
              : null;
            const zeroDeliverable = cleanedDeliverable !== null && cleanedDeliverable.length === 0;
            const brokerCap = extractSecretBrokerCapability(parsedSnapshot);
            return {
              secret_grants_capable: unsupported === null && !zeroDeliverable,
              ...(unsupported === "external_secret_server_unsupported" ? { external_secret_server: true } : {}),
              ...(restricted ? { secret_grants_restricted: true } : {}),
              ...(cleanedDeliverable !== null && canViewSecretMeta(r)
                ? { secret_grants_deliverable_keys: cleanedDeliverable }
                : {}),
              ...(brokerCap.capable ? { secret_broker_capable: true, secret_broker_scopes: brokerCap.scopes } : {}),
              ...(brokerCap.capable && brokerCap.keys !== null && canViewSecretMeta(r)
                ? { secret_broker_keys: brokerCap.keys }
                : {}),
              ...(!brokerCap.capable && brokerCap.unsupported_reason
                ? { secret_broker_unsupported_reason: brokerCap.unsupported_reason }
                : {}),
            };
          })(),
          ...(() => {
            if (!canViewSecretMeta(r)) return {};
            const rawMissing = parsedSnapshot?.missing_secret_keys;
            const cleaned = Array.isArray(rawMissing)
              ? rawMissing.filter((k: unknown) => typeof k === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)).slice(0, 64)
              : [];
            const rawReasons = parsedSnapshot?.missing_secret_key_reasons;
            const cleanedReasons: Record<string, "revoked" | "never_set"> = {};
            if (rawReasons && typeof rawReasons === "object" && !Array.isArray(rawReasons)) {
              let count = 0;
              for (const [k, v] of Object.entries(rawReasons as Record<string, unknown>)) {
                if (count >= 64) break;
                if (/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(k) && (v === "revoked" || v === "never_set")) {
                  cleanedReasons[k] = v;
                  count += 1;
                }
              }
            }
            return {
              ...(cleaned.length > 0 ? { missing_secret_keys: cleaned } : {}),
              ...(Object.keys(cleanedReasons).length > 0 ? { missing_secret_key_reasons: cleanedReasons } : {}),
            };
          })(),
          ...(() => {
            if (hideNodeModel) return {};
            const rawUnavail = parsedSnapshot?.unavailable_models;
            if (!Array.isArray(rawUnavail)) return {};
            const cleaned = rawUnavail
              .filter((m: unknown) => typeof m === "string" && /^[A-Za-z0-9._:/@*-]{1,128}$/.test(m.trim()))
              .map((m: string) => m.trim())
              .slice(0, 32);
            return cleaned.length > 0 ? { unavailable_models: cleaned } : {};
          })(),
          ...(() => {
            const state = parsedSnapshot?.vault_sync_boot_state;
            const validState = state === "synced" || state === "offline_fallback" || state === "timeout_fallback"
              ? state
              : undefined;
            const liveOrphans = typeof parsedSnapshot?.live_orphan_children === "number"
              && Number.isInteger(parsedSnapshot.live_orphan_children)
              && parsedSnapshot.live_orphan_children > 0
              ? Math.min(64, parsedSnapshot.live_orphan_children)
              : undefined;
            return {
              ...(validState ? { vault_sync_boot_state: validState } : {}),
              ...(liveOrphans ? { live_orphan_children: liveOrphans } : {}),
            };
          })(),
          lifecycle_controllable,
          lifecycle_daemon_node_id: controllable.get(r.node_id) ?? null,
          ...(management ? (management.get(r.node_id) ?? { managed: "none", adoption: null }) : {}),
          viewer_can: { permission_mode: canSetPermissionMode(r) },
          // #2969 —— 白名单读回来：null = 不限制；[] 不该出现（空数组在写入时已规范成 null）。
          peer_allowlist: normalizePeerAllowlist(peer_allowlist),
          tool_allowlist: normalizeToolAllowlist(tool_allowlist),
          // #2969 续 —— REST 写接口白名单（形如 "POST /api/task"）。null = 不限制。
          rest_allowlist: normalizePeerAllowlist(rest_allowlist),
          // 收件白名单（谁能给这个节点派活 / 发消息）。null = 谁都能发。
          inbox_allowlist: normalizePeerAllowlist(inbox_allowlist),
          // #1510 —— 管理员要能看出「谁的 transport 未知」才敢打开 strict。
          // 这一格**只读**，不参与任何判定（判定在 env-transport-policy.ts）。
          env_transport: envTransportOf(r.node_id, r.alias, r.network_id),
          // #3294 —— 「跑的是哪一份字节」。null 有两种成因（节点没报 / 老节点不报这个字段），
          // 所以配一个 note 说明该怎么读它 —— 单一 null 会把两种成因压成一个。
          build_commit: buildCommitOf(r.node_id, r.alias, r.network_id),
          build_note: "null = 这个节点没有上报 build_commit（老版本节点不会报）；空字符串不出现",
          restart_readiness: restartReadiness(r.node_id, r.alias, r.network_id, role, r.lifecycle_state ?? null),
          created_by_node_id: r.created_by_node_id ?? null,
          created_by_node_alias: r.created_by_node_id
            ? (creatorAliasMap.get(r.created_by_node_id) ?? r.created_by_node_alias ?? null)
            : (r.created_by_node_alias ?? null),
          created_by_grant_by: r.created_by_grant_by ?? null,
          created_by_grant_by_username: (!restAuth?.networkId && r.created_by_grant_by)
            ? (grantorNameMap.get(r.created_by_grant_by) ?? null)
            : null,
        };
      });
      // #3665 —— 部门范围管理：被授予「只管某部门」的人，列表里只看得到范围内节点。
      // 口径：无授权/global ⇒ 原样返回；有 department 授权 ⇒ 按节点 department_id 过滤（含子部门，
      // 无部门节点不可见——只归 global，拍板口径，见 canUserManageNode）。
      // 注意：owner 不受影响；admin 只有被授了部门范围才收窄（2026-11-26 起，之前 admin 一律放行是 bug）。
      //
      // 2026-11-21 负责人 修：原来判「是不是人的请求」用的是 restAuth.networkId——但人类令牌
      // （utok_）**恒为 null**（只有节点令牌/network token 才绑网络，见 resolveRestNetworkScope
      // 「Network tokens are forcibly scoped to their bound network」），这个判据一直是死码，
      // 部门范围从未真正收窄过列表。改成从 restScope 取单一网络 id；取不到（跨网络 token）就不收窄，
      // 不是「收窄」的覆盖范围，不强判。
      const scopedRows = (() => {
        if (!restAuth?.userId) return rows;
        const netIdForScope = singleNetworkId(restScope);
        if (!netIdForScope) return rows;
        const role = restCallerNetworkRole(restAuth, netIdForScope);
        // 管理员被授了「仅某部门」也收窄（见 userDeptScopeDenied 同日注释）；默认管理员没有部门授权，下面原样返回。
        if (role === "owner") return rows;
        const scope = userManageScope(netIdForScope, restAuth.userId);
        if (scope.kind === "global" || scope.deptIds.size === 0) return rows;   // 没有任何管理授权 ⇒ 保持既有可见性（本 PR 只管「收窄」）
        return rows.filter((r: any) =>
          canUserManageNode(scope, r.department_id ?? null)
          || (!restAuth.networkId && !!r.created_by_grant_by && r.created_by_grant_by === restAuth.userId));
      })();
      // Hash only the caller's final authorized representation, after department filtering.
      const payload = { ok: true, nodes: scopedRows, count: scopedRows.length };
      return withCors(req, req.method === "GET" ? conditionalJson(req, payload, { cache: false }) : Response.json(payload));
    }

    // ── REST: bump an already-queued task to the front of target inbox (#5379 Phase 1) ──
    const taskFrontMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/front$/);
    if (taskFrontMatch && req.method === "POST") {
      const rawToken = requestToken(req);
      const isHumanUtok = Boolean(
        rawToken.startsWith("utok_")
        && restAuth?.userId
        && !restAuth.networkId
        && !restAuth.isNodeChild
        && isHumanToken(restAuth.tokenId),
      );
      if (!isHumanUtok) {
        return withCors(req, Response.json({ ok: false, error: "permission_denied" }, { status: 403 }));
      }
      let taskId: string;
      try { taskId = decodeURIComponent(taskFrontMatch[1] ?? ""); } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_task_id" }, { status: 400 }));
      }
      if (!taskId || taskId.length > 200) {
        return withCors(req, Response.json({ ok: false, error: "invalid_task_id" }, { status: 400 }));
      }
      let clientRequestId: string | null = null;
      const rawBody = await req.text();
      if (rawBody.trim().length > 0) {
        let parsedBody: unknown;
        try { parsedBody = JSON.parse(rawBody); } catch {
          return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400 }));
        }
        if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
          return withCors(req, Response.json({ ok: false, error: "invalid_input" }, { status: 400 }));
        }
        const rawCid = (parsedBody as { client_request_id?: unknown }).client_request_id;
        if (rawCid !== undefined && rawCid !== null) {
          if (typeof rawCid !== "string" || rawCid.trim().length === 0 || rawCid.trim().length > 200) {
            return withCors(req, Response.json({ ok: false, error: "invalid_client_request_id" }, { status: 400 }));
          }
          clientRequestId = rawCid.trim();
        }
      }

      const params: any[] = [taskId];
      let sql = `SELECT ${TASK_REST_SELECT} FROM tasks WHERE task_id = ?1`;
      sql = addAgentTimelineScope(sql, params, restScope, { from: "from_name", to: "to_name", fromNodeId: "from_node_id", toNodeId: "to_node_id" });
      sql += " LIMIT 1";
      const task = db.get<any>(sql, ...params);
      if (!task) {
        return withCors(req, Response.json({ ok: false, error: "task_not_found", task_id: taskId }, { status: 404 }));
      }
      const taskNetId = typeof task.network_id === "string" && task.network_id ? task.network_id : singleNetworkId(restScope);
      const role = taskNetId ? restCallerNetworkRole(restAuth, taskNetId) : null;
      const isNetOwner = !!(taskNetId && restAuth?.userId && db.get<any>(
        "SELECT 1 FROM networks WHERE network_id = ?1 AND owner_id = ?2",
        taskNetId,
        restAuth.userId,
      ));
      const isNetOwnerOrAdmin = isAdmin || isNetOwner || role === "owner" || role === "admin";
      if (!isNetOwnerOrAdmin && !role) {
        return withCors(req, Response.json({ ok: false, error: "permission_denied" }, { status: 403 }));
      }
      const isTrueSender = !task.from_node_id && Boolean(restAuth?.username) && String(task.from_name ?? "") === restAuth!.username;
      if (!isTrueSender && !isNetOwnerOrAdmin) {
        return withCors(req, Response.json({ ok: false, error: "permission_denied" }, { status: 403 }));
      }
      if (!isNetOwnerOrAdmin && !canRestWriteNetworkAsHuman(restAuth, taskNetId, isAdmin)) {
        return withCors(req, Response.json({ ok: false, error: "permission_denied" }, { status: 403 }));
      }

      const outcome = bumpTaskToFront(db, {
        taskId,
        networkId: taskNetId ?? null,
        clientRequestId,
      });
      if (!outcome.ok) {
        return withCors(req, Response.json(
          {
            ok: false,
            error: outcome.error,
            ...(outcome.message ? { message: outcome.message } : {}),
            task_id: outcome.task_id,
          },
          { status: outcome.httpStatus },
        ));
      }
      return withCors(req, Response.json({
        ok: true,
        task_id: outcome.task_id,
        queue_position: outcome.queue_position,
        already: outcome.already,
      }));
    }

    // ── REST: recall a task (#5502, #72) ──
    const queueCancelMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/queue\/cancel$/);
    const taskRecallMatch = queueCancelMatch ?? url.pathname.match(/^\/api\/tasks?\/([^/]+)\/recall$/);
    if (taskRecallMatch && req.method === "POST") {
      const taskId = decodeURIComponent(taskRecallMatch[1] ?? "");
      const body = queueCancelMatch ? null : await req.json().catch(() => null) as { force?: unknown } | null;
      const force = body?.force === true;
      const params: any[] = [taskId];
      let sql = `SELECT ${TASK_REST_SELECT} FROM tasks WHERE task_id = ?1`;
      sql = addAgentTimelineScope(sql, params, restScope, { from: "from_name", to: "to_name", fromNodeId: "from_node_id", toNodeId: "to_node_id" });
      sql += " LIMIT 1";
      const task = db.get<any>(sql, ...params);
      if (!task) {
        return withCors(req, Response.json({ ok: false, error: "task_not_found", task_id: taskId }, { status: 404 }));
      }
      const taskNetId = typeof task.network_id === "string" && task.network_id ? task.network_id : singleNetworkId(restScope);
      if (!canRestWriteNetwork(restAuth, taskNetId, isAdmin)) {
        return withCors(req, Response.json({ ok: false, error: "permission_denied" }, { status: 403 }));
      }
      let actor = "dashboard";
      if (restAuth?.networkId) {
        const caller = nodeIdentity(restAuth.tokenId, restAuth.networkId);
        const isSender = !!caller && (
          (!!caller.nodeId && caller.nodeId === task.from_node_id)
          || (!!task.from_name && caller.aliases.includes(String(task.from_name)))
        );
        if (!isSender) {
          return withCors(req, Response.json({ ok: false, error: "recall_sender_only" }, { status: 403 }));
        }
        actor = caller.aliases[0] ?? caller.nodeId ?? "node";
      } else {
        const callerUsername = restAuth?.username ?? "";
        const isNetOwner = !!(taskNetId && restAuth?.userId && db.get<any>(
          "SELECT 1 FROM networks WHERE network_id = ?1 AND owner_id = ?2",
          taskNetId,
          restAuth.userId,
        ));
        const isSender = !!callerUsername && String(task.from_name ?? "") === callerUsername;
        const isRootOriginator = !!callerUsername && isRootHumanOriginator(db, task, callerUsername);
        if (!isSender && !isRootOriginator && !isAdmin && !isNetOwner) {
          return withCors(req, Response.json({ ok: false, error: "recall_sender_only" }, { status: 403 }));
        }
        actor = callerUsername || "admin";
      }
      let revision: string | undefined;
      if (queueCancelMatch) {
        const payload = await req.json().catch(() => null) as { receipt_id?: unknown } | null;
        if (typeof payload?.receipt_id !== "string" || !payload.receipt_id || !taskNetId) {
          return withCors(req, Response.json({ ok: false, error: "receipt_id_required" }, { status: 400 }));
        }
        const canQueueCancel = restAuth?.userId && (restAuth.networkId
          ? !!task.from_node_id && nodeIdentity(restAuth.tokenId, restAuth.networkId)?.nodeId === task.from_node_id
          : (!task.from_node_id && restAuth.username === task.from_name)
            || isRootHumanOriginator(db, task, restAuth.username));
        if (!canQueueCancel) {
          return withCors(req, Response.json({ ok: false, error: "recall_sender_only" }, { status: 403 }));
        }
        revision = payload.receipt_id;
      }
      const outcome = queueCancelMatch
        ? cancelWaiting(taskId, taskNetId!, revision!, actor, task.from_node_id)
        : recallTaskRecord(db, { task, actor, force });
      if (!outcome) {
        return withCors(req, Response.json({ ok: false, error: "queue_changed" }, { status: 409 }));
      }
      if (!outcome.ok) {
        return withCors(req, Response.json(
          { ok: false, error: outcome.error, task_id: outcome.task_id, task_status: outcome.task_status },
          { status: outcome.httpStatus },
        ));
      }
      if (force && !outcome.already_recalled) logAudit(restAuth?.userId ?? null, actor,
        "task_force_recall", "task", taskId, outcome.previous_status, undefined, taskNetId ?? undefined);
      evictTaskStageMemory(taskNetId, taskId);
      return withCors(req, Response.json(outcome));
    }

    // ── REST: whole-tree recall (#6915) ──
    const taskTreeRecallMatch = url.pathname.match(/^\/api\/tasks?\/([^/]+)\/tree\/recall$/);
    if (taskTreeRecallMatch && req.method === "POST") {
      if (!restAuth?.userId || restAuth.networkId) {
        return withCors(req, Response.json({ ok: false, error: "permission_denied" }, { status: 403 }));
      }
      let taskId: string;
      try { taskId = decodeURIComponent(taskTreeRecallMatch[1] ?? ""); } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_task_id" }, { status: 400 }));
      }
      if (!taskId || taskId.length > 200) {
        return withCors(req, Response.json({ ok: false, error: "invalid_task_id" }, { status: 400 }));
      }
      const params: any[] = [taskId];
      let sql = `SELECT ${TASK_REST_SELECT} FROM tasks WHERE task_id = ?1`;
      sql = addAgentTimelineScope(sql, params, restScope, { from: "from_name", to: "to_name", fromNodeId: "from_node_id", toNodeId: "to_node_id" });
      sql += " LIMIT 1";
      const root = db.get<any>(sql, ...params);
      if (!root) {
        return withCors(req, Response.json({ ok: false, error: "task_not_found", task_id: taskId }, { status: 404 }));
      }
      const taskNetId = typeof root.network_id === "string" && root.network_id ? root.network_id : singleNetworkId(restScope);
      if (!canRestWriteNetwork(restAuth, taskNetId, isAdmin)) {
        return withCors(req, Response.json({ ok: false, error: "permission_denied" }, { status: 403 }));
      }
      const role = taskNetId ? restCallerNetworkRole(restAuth, taskNetId) : null;
      const isNetOwner = !!(taskNetId && db.get<any>(
        "SELECT 1 FROM networks WHERE network_id = ?1 AND owner_id = ?2",
        taskNetId, restAuth.userId,
      ));
      const isRootSender = !root.from_node_id && Boolean(restAuth.username) && String(root.from_name ?? "") === restAuth.username;
      const isNetOwnerOrAdmin = isAdmin || isNetOwner || role === "owner" || role === "admin";
      if (!isRootSender && !isNetOwnerOrAdmin) {
        return withCors(req, Response.json({ ok: false, error: "recall_sender_only" }, { status: 403 }));
      }
      const result = recallTaskTree(db, {
        scope: restScope,
        root,
        actor: restAuth.username || "admin",
        onRecalled: (id, netId) => evictTaskStageMemory(netId, id),
      });
      return withCors(req, Response.json(result));
    }

    // ── REST: task tree aggregation (#6911) ──
    const taskTreeMatch = url.pathname.match(/^\/api\/tasks?\/([^/]+)\/tree$/);
    if (taskTreeMatch && req.method === "GET") {
      let taskId: string;
      try { taskId = decodeURIComponent(taskTreeMatch[1] ?? ""); } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_task_id" }, { status: 400 }));
      }
      if (!taskId || taskId.length > 200) {
        return withCors(req, Response.json({ ok: false, error: "invalid_task_id" }, { status: 400 }));
      }
      const viewer = resolveRequestAuth(req, { allowQueryToken: false });
      const tree = buildTaskTree(db, restScope, taskId, {
        humanViewer: viewer?.userId && !viewer.networkId && !viewer.isNodeChild && isHumanToken(viewer.tokenId)
          ? viewer.username : null,
      });
      if (!tree) {
        return withCors(req, Response.json({ ok: false, error: "task_not_found", task_id: taskId }, { status: 404 }));
      }
      return withCors(req, conditionalJson(req, tree, { cache: false }));
    }

    // ── REST: single task lookup (V2) ──
    const taskPathMatch = url.pathname.match(/^\/api\/tasks?\/([^/]+)$/);
    if (taskPathMatch && req.method === "GET") {
      const taskId = decodeURIComponent(taskPathMatch[1] ?? "");
      const params: any[] = [taskId];
      let sql = `SELECT ${TASK_REST_SELECT} FROM tasks WHERE task_id = ?1`;
      sql = addAgentTimelineScope(sql, params, restScope, { from: "from_name", to: "to_name", fromNodeId: "from_node_id", toNodeId: "to_node_id" });
      sql += " LIMIT 1";
      const rawTask = db.get(sql, ...params);
      if (!rawTask) {
        return withCors(req, Response.json({ ok: false, error: "task_not_found", task_id: taskId }, { status: 404 }));
      }
      // #2884 —— 共享会话忙：读取时补上「排队 / 会话等待」拆解（幂等，不改写入）。
      // #6059 —— 在途任务纯内存步骤历史回放：仅非终态且存在未过期内存 entry 时叠加，零 DB 写、无 entry 时零额外键。
      const task = overlayTaskStageFromMemory(
        typeof (rawTask as any).network_id === "string" ? (rawTask as any).network_id : null,
        withTaskAttachmentSummary(withBusyElapsed(rawTask as any)),
      );
      attachTaskQueues([task]);
      const taskNetworkId = typeof task.network_id === "string" ? task.network_id : null;
      const canonicalTarget = task.to_node_id
        ? null
        : resolveCanonicalAlias(taskNetworkId, String(task.to_name ?? "")).alias;
      const targetParams: unknown[] = [];
      let targetSql = "SELECT alias, status FROM sessions WHERE ";
      if (task.to_node_id) {
        targetSql += "node_id = ?1";
        targetParams.push(task.to_node_id);
      } else {
        targetSql += "alias = ?1";
        targetParams.push(canonicalTarget);
      }
      if (taskNetworkId) {
        targetSql += " AND network_id = ?2";
        targetParams.push(taskNetworkId);
      } else {
        targetSql += " AND network_id IS NULL";
      }
      targetSql += " ORDER BY updated_at DESC LIMIT 1";
      const targetSession = db.get<{ alias: string; status: string }>(targetSql, ...targetParams);
      const targetAlias = targetSession?.alias ?? canonicalTarget ?? String(task.to_name ?? "");
      const liveSseConnections = getSSEStats().sessions[`${taskNetworkId || "global"}:${targetAlias}`] ?? 0;
      // 🔴 #1083：这个目标【历史上有没有报过任何一次】运行时证据。
      //   只用 Hub 自己已有的数据算，不需要 agent 侧任何改动。
      //   为空时 runtime_submitted_at/consumed_at 是「不会走到」而不是「还没走到」，
      //   两者处置相反（别等去接线 vs 等）。参数编号沿用上面 targetSql 的写法。
      const evidenceParams: unknown[] = [];
      let evidenceSql = "SELECT 1 AS seen FROM tasks WHERE runtime_submitted_at IS NOT NULL AND ";
      if (task.to_node_id) {
        evidenceSql += "to_node_id = ?1";
        evidenceParams.push(task.to_node_id);
      } else {
        evidenceSql += "to_node_id IS NULL AND to_name = ?1";
        evidenceParams.push(canonicalTarget ?? String(task.to_name ?? ""));
      }
      if (taskNetworkId) {
        evidenceSql += " AND network_id = ?2";
        evidenceParams.push(taskNetworkId);
      } else {
        evidenceSql += " AND network_id IS NULL";
      }
      evidenceSql += " LIMIT 1";
      const targetEverReportedRuntimeEvidence =
        Boolean(db.get<{ seen: number }>(evidenceSql, ...evidenceParams));
      const diagnostic = diagnoseTask({
        status: String(task.status ?? "unknown"),
        runtimeSubmittedAt: typeof task.runtime_submitted_at === "string" ? task.runtime_submitted_at : null,
        consumedAt: typeof task.consumed_at === "string" ? task.consumed_at : null,
        targetSessionStatus: targetSession?.status ?? null,
        targetSessionExists: Boolean(targetSession),
        liveSseConnections,
        targetEverReportedRuntimeEvidence,
      });
      task.late_replies = listTaskLateReplies(db, taskId, taskNetworkId);
      return withCors(req, Response.json({ ok: true, task, diagnostic }));
    }

    // ── REST: tasks table (V2) ──
    // 机器别名（admin 2026-11-21）：按 hostname 聚合，同一台机器的多个节点共享一个别名。
    const machineAliasMatch = url.pathname.match(/^\/api\/machines\/([^/]+)$/);
    if (machineAliasMatch) {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth_required" }, { status: 401 }));
      const host = decodeURIComponent(machineAliasMatch[1] ?? "");
      if (!host) return withCors(req, Response.json({ ok: false, error: "hostname_required" }, { status: 400 }));
      if (req.method === "GET") {
        const row = getMachineAlias(host);
        return withCors(req, Response.json({
          ok: true, hostname: host, alias: row?.alias ?? null, updated_at: row?.updated_at ?? null,
          nodes_on_host: countNodesOnHost(host),
        }));
      }
      if (req.method === "PUT") {
        // 只允许人改机器名：节点令牌改名等于允许 agent 伪装机器身份。
        if (!isHumanToken(restAuth.tokenId)) return userTokenRequired(req);
        let body: any;
        try { body = await req.json(); } catch { return withCors(req, Response.json({ ok: false, error: "invalid JSON" }, { status: 400 })); }
        const alias = normalizeMachineAlias(body?.alias);
        if (!alias) return withCors(req, Response.json({ ok: false, error: "invalid_machine_alias", max: MACHINE_ALIAS_MAX }, { status: 400 }));
        const row = setMachineAlias(host, alias, restAuth.username ?? null);
        return withCors(req, Response.json({ ok: true, hostname: row.hostname, alias: row.alias, updated_at: row.updated_at, nodes_on_host: countNodesOnHost(host) }));
      }
      return withCors(req, Response.json({ ok: false, error: "method_not_allowed" }, { status: 405 }));
    }

    // #4987 —— 收件箱可见入口（只读，只读自己的）。
    // 背景：Hub 一直能算 inbox_pending=N，但没有任何接口能列出那 N 条；
    // 运维/用户只能看到计数，无法自证「对方到底发了什么」。
    // 鉴权与 get_inbox / ack_inbox 用同一个 resolveInboxCaller ⇒ 只能读自己的，
    // 读别人一律 { ok:false, error:"inbox_identity_mismatch" }（显式拒绝，不是空数组）。
    if (url.pathname === "/api/inbox" && req.method === "GET") {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth_required" }, { status: 401 }));
      const requestedAlias = (url.searchParams.get("alias") || "").trim();
      if (!requestedAlias) return withCors(req, Response.json({ ok: false, error: "alias_required" }, { status: 400 }));
      const recipient = resolveInboxCaller(requestedAlias, {
        tokenId: restAuth.tokenId, userId: restAuth.userId ?? null, networkId: restAuth.networkId ?? null,
        // 🔴 必须用 nodeIdentity 判「是不是节点令牌」：节点令牌同时带 userId（代表其主人），
        //    用 `!!networkId && !userId` 判会把节点令牌误当成用户令牌 ⇒ owner 角色可读任意 alias（实测踩到）。
        nodeToken: !!nodeIdentity(restAuth.tokenId, restAuth.networkId), identityRejected: false,
      });
      if (!recipient.ok) return withCors(req, Response.json(recipient, { status: 403 }));
      // #4987 review：跨网络的 owner 令牌必须 403 —— 目标 alias 必须在**调用方自己的网络**里存在。
      // 否则同名 alias 会把别的网络的收件箱露出来。
      const inNet = restAuth.networkId && recipient.delegated
        ? !!db.get<{ node_id: string }>(
            "SELECT node_id FROM nodes WHERE alias = ?1 AND network_id = ?2 LIMIT 1",
            recipient.alias, restAuth.networkId,
          )
        : true;
      if (inboxCrossNetworkRejected({ callerNetworkId: restAuth.networkId ?? null, delegated: recipient.delegated, inNetwork: inNet })) {
        return withCors(req, Response.json({ ok: false, error: "inbox_identity_mismatch" }, { status: 403 }));
      }
      const limit = Math.min(Number(url.searchParams.get("limit")) || 50, 200);
      // preview 口径（与 #4987 判据一致）：按码点截断 ≤200，超长追加单个「…」，换行折叠成空格。
      // 代读（scope=delegated）时不带出 network_id IS NULL 的旧行，见 inboxNetworkFilter。
      const inboxParams: unknown[] = [recipient.alias, restAuth.networkId ?? null];
      const netFilter = inboxNetworkFilter(recipient.delegated) + inboxPrincipalFilter(recipient.principal, inboxParams);
      const rows = db.all<{ id: string; from_session: string | null; created_at: string; content: string | null; acked: number | null; task_id: string | null }>(
        `SELECT id, from_session, created_at, content, acked, task_id FROM inbox
         WHERE session_name = ?1 AND acked = 0 AND ${netFilter}
         ORDER BY created_at DESC, id DESC LIMIT ?${inboxParams.length + 1}`,
        ...inboxParams, limit,
      );
      // #4987 复核修正：pending 必须是「未读总数」，不受 limit 影响；返回的条数单列 returned。
      const total = db.get<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM inbox WHERE session_name = ?1 AND acked = 0 AND ${netFilter}`,
        ...inboxParams,
      )?.cnt ?? 0;
      // #4987 review：at 输出 ISO-8601 UTC（SQLite 存的是 'YYYY-MM-DD HH:MM:SS'，补 T 与 Z）；
      // pending 已在上面用单独 COUNT 算成「总积压」，不受 limit 影响。
      const isoUtc = inboxAtIsoUtc;
      const preview = (text: string | null): string => {
        const flat = (text ?? "").replace(/\s+/g, " ").trim();
        const cps = Array.from(flat);
        return cps.length > 200 ? cps.slice(0, 200).join("") + "…" : flat;
      };
      return withCors(req, Response.json({
        ok: true,
        alias: recipient.alias,
        pending: total,
        returned: rows.length,
        // 代读标记：由 resolveInboxCaller 判定后透传（不要在这里用 alias 比较——规范化后恒等，会恒为 self）。
        scope: inboxScope(recipient.delegated),
        messages: rows.map((r) => ({
          id: r.id, from: r.from_session ?? "", at: isoUtc(r.created_at), preview: preview(r.content),
          acked: r.acked === 1, is_task: r.task_id !== null,
        })),
      }));
    }

    // #4825 —— 某节点 OpenCode Server 上的会话列表（REST，不是 MCP 工具）。
    // 为什么走 REST：用这个列表的是 App 向导（本来就只读 /api/nodes、/api/inbox），
    // 做成 MCP 工具会占 tools/list 的按角色字节预算（#476 天花板）；
    // 也刻意不合并进 get_opencode_catalog —— 会话列表权限比目录更严，
    // 同一工具里按 action 分派不同权限正是 #3639 那类 bug 的温床。
    const opencodeSessionsMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)\/opencode-sessions$/);
    if (opencodeSessionsMatch && req.method === "GET") {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth_required" }, { status: 401 }));
      const targetNodeId = decodeURIComponent(opencodeSessionsMatch[1] ?? "");
      const scopedParams: any[] = [targetNodeId];
      let scopedSql = "SELECT node_id, alias, network_id, runtime, department_id, config_snapshot FROM nodes WHERE node_id = ?1";
      scopedSql = addNetworkScope(scopedSql, scopedParams, restScope);
      scopedSql += " LIMIT 1";
      const target = db.get<any>(scopedSql, ...scopedParams);
      if (!target) {
        return withCors(req, Response.json({ ok: false, error: "node_not_found", node_id: targetNodeId }, { status: 404 }));
      }
      // 🔴 节点令牌一律 403：节点令牌同样带着主人的 userId（#3639 踩过），
      // 不识别它就会拿到主人角色，任何 agent 都能列同网络任意节点的会话。
      // 这个接口是给**人**用的向导，agent 不需要。
      // 默认拒绝（负责人 2026-11-19 review）：共用 isHumanToken —— 真节点令牌、身份不明的
      // 节点令牌（绑定缺失/歧义/别的网络）、以及 name 以 node: 开头的失效绑定，全都不放行。
      if (!isHumanToken(restAuth.tokenId)) {
        return withCors(req, Response.json({ ok: false, error: "node_token_forbidden", message: "this endpoint is for humans (app wizard), not nodes" }, { status: 403 }));
      }
      // 权限只走这一个判定函数（会话标题与目录本身就是敏感信息）。
      const viewerRole = restAuth.userId && target.network_id ? restCallerNetworkRole(restAuth, target.network_id) : null;
      const managesTarget = !!(restAuth.userId && target.network_id && target.department_id)
        && managedDepartmentIds(target.network_id, restAuth.userId).includes(target.department_id);
      const verdict = canListOpencodeSessions({
        role: viewerRole ?? null,
        targetDepartmentId: target.department_id ?? null,
        managesTargetDepartment: managesTarget,
      });
      if (!verdict.ok) return withCors(req, Response.json(verdict, { status: 403 }));

      // 失败码三件套（负责人 2026-11-19 定字面量）
      // 与 #3641 同一口径（共用 opencode-runtime.ts，不写第二份）：
      // runtime 为空、或报了代际 / opencode_server 都不能判死。
      const snapForRuntime: any = (() => {
        try { return target.config_snapshot ? JSON.parse(target.config_snapshot) : {}; } catch { return {}; }
      })();
      const gen = snapForRuntime?.flags?.opencodeGeneration === "v1" || snapForRuntime?.flags?.opencodeGeneration === "v2"
        ? snapForRuntime.flags.opencodeGeneration : null;
      const serverUrl = typeof snapForRuntime?.opencode_server === "string" ? snapForRuntime.opencode_server : null;
      if (!runtimeIsOpencode({ runtime: target.runtime, generation: gen, opencodeServer: serverUrl })) {
        return withCors(req, Response.json({ ok: false, error: "unsupported_runtime", runtime: target.runtime ?? null }, { status: 409 }));
      }
      // #4821 —— 代读已接（请求通道）：Hub 写一条请求行，daemon 拉走、读本地 OpenCode V2、回填原始页，
      // Hub 统一投影。权限判定仍只走上面 #4825 那套（人 + canListOpencodeSessions + runtime 检查），
      // 两套实现合并成一条路由：删掉重复注册，避免再有人改错块（2026-11-22）。
      const cursor = url.searchParams.get("cursor") || null;
      const rawLimit = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
      const limitN = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 100) : 50;
      const fresh = findFreshResult(db, target.network_id, target.node_id, cursor);
      if (fresh?.result_json) {
        let parsed: any = null;
        try { parsed = JSON.parse(fresh.result_json); } catch { parsed = null; }
        if (parsed) {
          return withCors(req, Response.json({
            ok: true, cached: true, data: parsed.data ?? [], next_cursor: parsed.cursor?.next ?? null,
            request_id: fresh.request_id, node_id: target.node_id,
          }));
        }
      }
      const open = findOpenRequest(db, target.network_id, target.node_id, cursor)
        ?? createSessionRequest(db, { networkId: target.network_id, nodeId: target.node_id, cursor, limit: limitN, createdBy: restAuth.userId ?? null });
      return withCors(req, Response.json({
        ok: true, pending: true, request_id: open.request_id,
        poll: `/api/session-requests/${open.request_id}`, node_id: target.node_id,
      }));
    }

    // #4821 —— 轮询会话列表请求的结果（与上面的路由配对；权限仍是 #4825 那套判定的产物：
    // 只有创建者本人或 owner/admin 能看，其它一律 404 假装不存在）。
    const sessionReqMatch = url.pathname.match(/^\/api\/session-requests\/([^/]+)$/);
    if (sessionReqMatch && req.method === "GET") {
      if (!restAuth) return withCors(req, Response.json({ ok: false, error: "auth required" }, { status: 401 }));
      if (restAuth.networkId) return userTokenRequired(req);
      const row = getSessionRequest(db, decodeURIComponent(sessionReqMatch[1]));
      if (!row) return withCors(req, Response.json({ ok: false, error: "request_not_found" }, { status: 404 }));
      const role = restCallerNetworkRole(restAuth, row.network_id);
      const isOwner = !!row.created_by && row.created_by === restAuth.userId;
      if (!isOwner && !(role === "owner" || role === "admin" || isAdmin)) {
        return withCors(req, Response.json({ ok: false, error: "request_not_found" }, { status: 404 }));
      }
      if (row.status === "succeeded" && row.result_json) {
        let parsed: any = null;
        try { parsed = JSON.parse(row.result_json); } catch { parsed = null; }
        return withCors(req, Response.json({ ok: true, status: row.status, data: parsed?.data ?? [], next_cursor: parsed?.cursor?.next ?? null }));
      }
      if (row.status === "failed") return withCors(req, Response.json({ ok: false, status: row.status, error: row.error ?? "failed" }, { status: 502 }));
      return withCors(req, Response.json({ ok: true, status: row.status, pending: true }));
    }

    // #6070 — Long-polling read for `node_rules_requests` results (rules / skills / files / logs).
    // Reuses the exact SEC-1, creator-token, stale-timeout, and `logs_tail` single-read purge
    // semantics of MCP `get_rules_file_result`, without touching `tools/list`.
    const rulesFileResultMatch = url.pathname.match(/^\/api\/rules-file-results\/([^/]+)$/);
    if (rulesFileResultMatch && req.method === "GET") {
      const headerAuthErr = requireAuth(req, { allowQueryToken: false });
      if (headerAuthErr) return withCors(req, headerAuthErr);
      const headerAuth = resolveRequestAuth(req, { allowQueryToken: false });
      const rawCredential = requestToken(req, { allowQueryToken: false });
      let requestId = "";
      try {
        requestId = decodeURIComponent(rulesFileResultMatch[1] ?? "").trim();
      } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_request_id" }, { status: 400 }));
      }
      if (!requestId || requestId.length > 200) {
        return withCors(req, Response.json({ ok: false, error: "invalid_request_id" }, { status: 400 }));
      }
      const caller = {
        authCtx: headerAuth,
        requestedNetworkId: url.searchParams.get("network_id"),
        callerTokenIsNetwork: Boolean(headerAuth?.networkId) || rawCredential.startsWith("ntok_"),
        callerTokenId: headerAuth?.tokenId ?? null,
      };
      const noStore = { "Cache-Control": "no-store" };
      const initial = readRulesFileResult(requestId, caller);
      if (!initial.ok || initial.terminal) {
        return withCors(req, Response.json(initial.body, { status: initial.httpStatus, headers: noStore }));
      }
      const waitMs = clampRulesFileWaitMs(url.searchParams.get("wait_ms"));
      if (waitMs <= 0) {
        return withCors(req, Response.json(initial.body, { status: 200, headers: noStore }));
      }
      const remainingUntilStaleMs = Math.max(1, RULES_REQUEST_STALE_MS - initial.ageMs + 25);
      const effectiveWaitMs = Math.min(waitMs, remainingUntilStaleMs);
      const waitOutcome = await waitForRulesFileResult(requestId, effectiveWaitMs, req.signal);
      if (waitOutcome === "aborted" || req.signal.aborted) {
        // Client already disconnected: do not burn single-read `logs_tail` results.
        return withCors(req, Response.json({ ok: false, error: "client_aborted", request_id: requestId }, { status: 499, headers: noStore }));
      }
      const finalResult = readRulesFileResult(requestId, caller);
      return withCors(req, Response.json(finalResult.body, { status: finalResult.httpStatus, headers: noStore }));
    }

    // #6074 (#6072 PR2) — OpenCode V2 native Provider encrypted RPC relay (REST-only, 0 B tools/list).
    const ocV2ProvClientPost = url.pathname.match(/^\/api\/nodes\/([^/]+)\/opencode-v2\/provider$/);
    const ocV2ProvClientGet = url.pathname.match(/^\/api\/nodes\/([^/]+)\/opencode-v2\/provider\/([^/]+)$/);
    const ocV2ProvNodePull = url.pathname.match(/^\/api\/node\/opencode-v2-provider-requests\/([^/]+)$/);
    const ocV2ProvNodeAck = url.pathname.match(/^\/api\/node\/opencode-v2-provider-requests\/([^/]+)\/ack$/);

    if ((ocV2ProvClientPost && req.method === "POST") || (ocV2ProvClientGet && req.method === "GET")) {
      const noStore = { "Cache-Control": "no-store" };
      const headerAuthErr = requireAuth(req, { allowQueryToken: false });
      if (headerAuthErr) return withCors(req, headerAuthErr);
      const headerAuth = resolveRequestAuth(req, { allowQueryToken: false });
      const rawCredential = requestToken(req, { allowQueryToken: false });
      const caller = {
        authCtx: headerAuth,
        rawCredential,
        requestedNetworkId: url.searchParams.get("network_id"),
      };
      let nodeId = "";
      try {
        nodeId = decodeURIComponent((ocV2ProvClientPost ?? ocV2ProvClientGet)![1] ?? "").trim();
      } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_node_id" }, { status: 400, headers: noStore }));
      }
      if (!nodeId || nodeId.length > 200) {
        return withCors(req, Response.json({ ok: false, error: "invalid_node_id" }, { status: 400, headers: noStore }));
      }

      if (ocV2ProvClientPost && req.method === "POST") {
        const cl = Number(req.headers.get("content-length") ?? "");
        if (Number.isFinite(cl) && cl > OPENCODE_V2_PROVIDER_CLIENT_MAX_BODY_BYTES) {
          return withCors(req, Response.json({ ok: false, error: "payload_too_large" }, { status: 413, headers: noStore }));
        }
        let body: unknown;
        try {
          const rawText = await req.text();
          if (Buffer.byteLength(rawText, "utf8") > OPENCODE_V2_PROVIDER_CLIENT_MAX_BODY_BYTES) {
            return withCors(req, Response.json({ ok: false, error: "payload_too_large" }, { status: 413, headers: noStore }));
          }
          body = rawText.trim() ? JSON.parse(rawText) : null;
        } catch {
          return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400, headers: noStore }));
        }
        const created = createOpenCodeV2ProviderRequest(caller, nodeId, body);
        if (!created.ok || created.terminal) {
          return withCors(req, Response.json(created.body, { status: created.httpStatus, headers: noStore }));
        }
        const waitMs = clampOpenCodeV2ProviderWaitMs(
          url.searchParams.get("wait_ms"),
          OPENCODE_V2_PROVIDER_WAIT_DEFAULT_MS,
        );
        if (waitMs <= 0) {
          return withCors(req, Response.json(created.body, { status: 200, headers: noStore }));
        }
        const remainingMs = Math.max(1, created.expiresAt - Date.now() + 25);
        const waitOutcome = await waitForOpenCodeV2ProviderResult(
          created.requestId,
          Math.min(waitMs, remainingMs),
          req.signal,
        );
        if (waitOutcome === "aborted" || req.signal.aborted) {
          return withCors(req, Response.json({ ok: false, error: "client_aborted", request_id: created.requestId }, { status: 499, headers: noStore }));
        }
        const finalRes = readOpenCodeV2ProviderRequest(caller, nodeId, created.requestId);
        return withCors(req, Response.json(finalRes.body, { status: finalRes.httpStatus, headers: noStore }));
      }

      // GET /api/nodes/:nodeId/opencode-v2/provider/:requestId
      let requestId = "";
      try {
        requestId = decodeURIComponent(ocV2ProvClientGet![2] ?? "").trim();
      } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_request_id" }, { status: 400, headers: noStore }));
      }
      if (!requestId || requestId.length > 200) {
        return withCors(req, Response.json({ ok: false, error: "invalid_request_id" }, { status: 400, headers: noStore }));
      }
      const initial = readOpenCodeV2ProviderRequest(caller, nodeId, requestId);
      if (!initial.ok || initial.terminal) {
        return withCors(req, Response.json(initial.body, { status: initial.httpStatus, headers: noStore }));
      }
      const waitMs = clampOpenCodeV2ProviderWaitMs(url.searchParams.get("wait_ms"), 0);
      if (waitMs <= 0) {
        return withCors(req, Response.json(initial.body, { status: 200, headers: noStore }));
      }
      const remainingMs = Math.max(1, initial.expiresAt - Date.now() + 25);
      const waitOutcome = await waitForOpenCodeV2ProviderResult(
        requestId,
        Math.min(waitMs, remainingMs),
        req.signal,
      );
      if (waitOutcome === "aborted" || req.signal.aborted) {
        return withCors(req, Response.json({ ok: false, error: "client_aborted", request_id: requestId }, { status: 499, headers: noStore }));
      }
      const finalRes = readOpenCodeV2ProviderRequest(caller, nodeId, requestId);
      return withCors(req, Response.json(finalRes.body, { status: finalRes.httpStatus, headers: noStore }));
    }

    if ((ocV2ProvNodePull && req.method === "GET") || (ocV2ProvNodeAck && req.method === "POST")) {
      const noStore = { "Cache-Control": "no-store" };
      const headerAuthErr = requireAuth(req, { allowQueryToken: false });
      if (headerAuthErr) return withCors(req, headerAuthErr);
      const headerAuth = resolveRequestAuth(req, { allowQueryToken: false });
      const rawCredential = requestToken(req, { allowQueryToken: false });
      const nodeCaller = {
        tokenId: headerAuth?.tokenId ?? null,
        networkId: headerAuth?.networkId ?? null,
        rawCredential,
      };
      let requestId = "";
      try {
        requestId = decodeURIComponent((ocV2ProvNodePull ?? ocV2ProvNodeAck)![1] ?? "").trim();
      } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_request_id" }, { status: 400, headers: noStore }));
      }
      if (!requestId || requestId.length > 200) {
        return withCors(req, Response.json({ ok: false, error: "invalid_request_id" }, { status: 400, headers: noStore }));
      }
      if (ocV2ProvNodePull && req.method === "GET") {
        const pulled = pullOpenCodeV2ProviderRequest(nodeCaller, requestId);
        return withCors(req, Response.json(pulled.body, { status: pulled.httpStatus, headers: noStore }));
      }
      const cl = Number(req.headers.get("content-length") ?? "");
      if (Number.isFinite(cl) && cl > OPENCODE_V2_PROVIDER_ACK_MAX_BODY_BYTES) {
        return withCors(req, Response.json({ ok: false, error: "payload_too_large" }, { status: 413, headers: noStore }));
      }
      let ackBody: unknown;
      try {
        const rawText = await req.text();
        if (Buffer.byteLength(rawText, "utf8") > OPENCODE_V2_PROVIDER_ACK_MAX_BODY_BYTES) {
          return withCors(req, Response.json({ ok: false, error: "payload_too_large" }, { status: 413, headers: noStore }));
        }
        ackBody = rawText.trim() ? JSON.parse(rawText) : null;
      } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400, headers: noStore }));
      }
      const acked = ackOpenCodeV2ProviderRequest(nodeCaller, requestId, ackBody);
      return withCors(req, Response.json(acked.body, { status: acked.httpStatus, headers: noStore }));
    }

    // #6135 (#6131 PR2) — Single-node Codex Device Code login control plane (REST-only, 0 B tools/list,
    // reuses `node_rules_requests` doorbell + strict human node-owner / owner / admin auth + URL whitelist).
    const codexLoginPost = url.pathname.match(/^\/api\/nodes\/([^/]+)\/codex-login$/);
    const codexLoginGet = url.pathname.match(/^\/api\/nodes\/([^/]+)\/codex-login\/([^/]+)$/);
    if ((codexLoginPost && req.method === "POST") || (codexLoginGet && req.method === "GET")) {
      const noStore = { "Cache-Control": "no-store" };
      const headerAuthErr = requireAuth(req, { allowQueryToken: false });
      if (headerAuthErr) return withCors(req, headerAuthErr);
      const headerAuth = resolveRequestAuth(req, { allowQueryToken: false });
      const rawCredential = requestToken(req, { allowQueryToken: false });
      let nodeId = "";
      try {
        nodeId = decodeURIComponent((codexLoginPost ?? codexLoginGet)![1] ?? "").trim();
      } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_node_id" }, { status: 400, headers: noStore }));
      }
      if (!nodeId || nodeId.length > 200) {
        return withCors(req, Response.json({ ok: false, error: "invalid_node_id" }, { status: 400, headers: noStore }));
      }
      const caller = {
        authCtx: headerAuth,
        rawCredential,
        isAdmin,
        requestedNetworkId: url.searchParams.get("network_id"),
        networkRole: (networkId: string) => restCallerNetworkRole(headerAuth, networkId),
      };

      if (codexLoginPost && req.method === "POST") {
        const cl = Number(req.headers.get("content-length") ?? "");
        if (Number.isFinite(cl) && cl > CODEX_LOGIN_MAX_BODY_BYTES) {
          return withCors(req, Response.json({ ok: false, error: "payload_too_large" }, { status: 413, headers: noStore }));
        }
        let body: unknown;
        try {
          const rawText = await req.text();
          if (Buffer.byteLength(rawText, "utf8") > CODEX_LOGIN_MAX_BODY_BYTES) {
            return withCors(req, Response.json({ ok: false, error: "payload_too_large" }, { status: 413, headers: noStore }));
          }
          body = rawText.trim() ? JSON.parse(rawText) : null;
        } catch {
          return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400, headers: noStore }));
        }
        const enqueued = enqueueCodexLoginRequest(caller, nodeId, body);
        if (!enqueued.ok || enqueued.terminal) {
          return withCors(req, Response.json(enqueued.body, { status: enqueued.httpStatus, headers: noStore }));
        }
        const action = (body as Record<string, unknown> | null)?.action;
        const defaultWaitMs = action === "start" ? CODEX_LOGIN_START_DEFAULT_WAIT_MS : CODEX_LOGIN_POLL_DEFAULT_WAIT_MS;
        const waitMs = clampCodexLoginWaitMs(url.searchParams.get("wait_ms"), defaultWaitMs);
        if (waitMs <= 0) {
          return withCors(req, Response.json(enqueued.body, { status: 200, headers: noStore }));
        }
        const waitOutcome = await waitForRulesFileResult(enqueued.requestId, waitMs, req.signal);
        if (waitOutcome === "aborted" || req.signal.aborted) {
          return withCors(req, Response.json({ ok: false, error: "client_aborted", request_id: enqueued.requestId }, { status: 499, headers: noStore }));
        }
        const finalRes = readCodexLoginRequest(caller, nodeId, enqueued.requestId);
        return withCors(req, Response.json(finalRes.body, { status: finalRes.httpStatus, headers: noStore }));
      }

      let requestId = "";
      try {
        requestId = decodeURIComponent(codexLoginGet![2] ?? "").trim();
      } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_request_id" }, { status: 400, headers: noStore }));
      }
      if (!requestId || requestId.length > 200) {
        return withCors(req, Response.json({ ok: false, error: "invalid_request_id" }, { status: 400, headers: noStore }));
      }
      const initial = readCodexLoginRequest(caller, nodeId, requestId);
      if (!initial.ok || initial.terminal) {
        return withCors(req, Response.json(initial.body, { status: initial.httpStatus, headers: noStore }));
      }
      const waitMs = clampCodexLoginWaitMs(url.searchParams.get("wait_ms"), 0);
      if (waitMs <= 0) {
        return withCors(req, Response.json(initial.body, { status: 200, headers: noStore }));
      }
      const remainingMs = Math.max(1, RULES_REQUEST_STALE_MS - initial.ageMs + 25);
      const waitOutcome = await waitForRulesFileResult(requestId, Math.min(waitMs, remainingMs), req.signal);
      if (waitOutcome === "aborted" || req.signal.aborted) {
        return withCors(req, Response.json({ ok: false, error: "client_aborted", request_id: requestId }, { status: 499, headers: noStore }));
      }
      const finalRes = readCodexLoginRequest(caller, nodeId, requestId);
      return withCors(req, Response.json(finalRes.body, { status: finalRes.httpStatus, headers: noStore }));
    }

    // #6175 — Single-node Grok Device Code login control plane (REST-only, 0 B tools/list,
    // 1:1 mirror of `/api/nodes/:id/codex-login` over `node_rules_requests` doorbell + strict RBAC + URL allowlist).
    const grokLoginPost = url.pathname.match(/^\/api\/nodes\/([^/]+)\/grok-login$/);
    const grokLoginGet = url.pathname.match(/^\/api\/nodes\/([^/]+)\/grok-login\/([^/]+)$/);
    if ((grokLoginPost && req.method === "POST") || (grokLoginGet && req.method === "GET")) {
      const noStore = { "Cache-Control": "no-store" };
      const headerAuthErr = requireAuth(req, { allowQueryToken: false });
      if (headerAuthErr) return withCors(req, headerAuthErr);
      const headerAuth = resolveRequestAuth(req, { allowQueryToken: false });
      const rawCredential = requestToken(req, { allowQueryToken: false });
      let nodeId = "";
      try {
        nodeId = decodeURIComponent((grokLoginPost ?? grokLoginGet)![1] ?? "").trim();
      } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_node_id" }, { status: 400, headers: noStore }));
      }
      if (!nodeId || nodeId.length > 200) {
        return withCors(req, Response.json({ ok: false, error: "invalid_node_id" }, { status: 400, headers: noStore }));
      }
      const caller = {
        authCtx: headerAuth,
        rawCredential,
        isAdmin,
        requestedNetworkId: url.searchParams.get("network_id"),
        networkRole: (networkId: string) => restCallerNetworkRole(headerAuth, networkId),
      };

      if (grokLoginPost && req.method === "POST") {
        const cl = Number(req.headers.get("content-length") ?? "");
        if (Number.isFinite(cl) && cl > GROK_LOGIN_MAX_BODY_BYTES) {
          return withCors(req, Response.json({ ok: false, error: "payload_too_large" }, { status: 413, headers: noStore }));
        }
        let body: unknown;
        try {
          const rawText = await req.text();
          if (Buffer.byteLength(rawText, "utf8") > GROK_LOGIN_MAX_BODY_BYTES) {
            return withCors(req, Response.json({ ok: false, error: "payload_too_large" }, { status: 413, headers: noStore }));
          }
          body = rawText.trim() ? JSON.parse(rawText) : null;
        } catch {
          return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400, headers: noStore }));
        }
        const enqueued = enqueueGrokLoginRequest(caller, nodeId, body);
        if (!enqueued.ok || enqueued.terminal) {
          return withCors(req, Response.json(enqueued.body, { status: enqueued.httpStatus, headers: noStore }));
        }
        const action = (body as Record<string, unknown> | null)?.action;
        const defaultWaitMs = action === "start" ? GROK_LOGIN_START_DEFAULT_WAIT_MS : GROK_LOGIN_POLL_DEFAULT_WAIT_MS;
        const waitMs = clampGrokLoginWaitMs(url.searchParams.get("wait_ms"), defaultWaitMs);
        if (waitMs <= 0) {
          return withCors(req, Response.json(enqueued.body, { status: 200, headers: noStore }));
        }
        const waitOutcome = await waitForRulesFileResult(enqueued.requestId, waitMs, req.signal);
        if (waitOutcome === "aborted" || req.signal.aborted) {
          return withCors(req, Response.json({ ok: false, error: "client_aborted", request_id: enqueued.requestId }, { status: 499, headers: noStore }));
        }
        const finalRes = readGrokLoginRequest(caller, nodeId, enqueued.requestId);
        return withCors(req, Response.json(finalRes.body, { status: finalRes.httpStatus, headers: noStore }));
      }

      let requestId = "";
      try {
        requestId = decodeURIComponent(grokLoginGet![2] ?? "").trim();
      } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_request_id" }, { status: 400, headers: noStore }));
      }
      if (!requestId || requestId.length > 200) {
        return withCors(req, Response.json({ ok: false, error: "invalid_request_id" }, { status: 400, headers: noStore }));
      }
      const initial = readGrokLoginRequest(caller, nodeId, requestId);
      if (!initial.ok || initial.terminal) {
        return withCors(req, Response.json(initial.body, { status: initial.httpStatus, headers: noStore }));
      }
      const waitMs = clampGrokLoginWaitMs(url.searchParams.get("wait_ms"), 0);
      if (waitMs <= 0) {
        return withCors(req, Response.json(initial.body, { status: 200, headers: noStore }));
      }
      const remainingMs = Math.max(1, RULES_REQUEST_STALE_MS - initial.ageMs + 25);
      const waitOutcome = await waitForRulesFileResult(requestId, Math.min(waitMs, remainingMs), req.signal);
      if (waitOutcome === "aborted" || req.signal.aborted) {
        return withCors(req, Response.json({ ok: false, error: "client_aborted", request_id: requestId }, { status: 499, headers: noStore }));
      }
      const finalRes = readGrokLoginRequest(caller, nodeId, requestId);
      return withCors(req, Response.json(finalRes.body, { status: finalRes.httpStatus, headers: noStore }));
    }

    // #6197 PR 2 — Host-supervisor one-click runtime CLI install control plane (REST-only, 0 new DB tables,
    // 0 new MCP tools; reuses `node_rules_requests` doorbell + strict owner/admin RBAC + Codex allowlist).
    const runtimeInstallPost = url.pathname.match(/^\/api\/nodes\/([^/]+)\/runtime-install$/);
    const runtimeInstallGet = url.pathname.match(/^\/api\/nodes\/([^/]+)\/runtime-install\/([^/]+)$/);
    if ((runtimeInstallPost && req.method === "POST") || (runtimeInstallGet && req.method === "GET")) {
      const noStore = { "Cache-Control": "no-store" };
      const headerAuthErr = requireAuth(req, { allowQueryToken: false });
      if (headerAuthErr) return withCors(req, headerAuthErr);
      const headerAuth = resolveRequestAuth(req, { allowQueryToken: false });
      const rawCredential = requestToken(req, { allowQueryToken: false });
      let daemonNodeId = "";
      try {
        daemonNodeId = decodeURIComponent((runtimeInstallPost ?? runtimeInstallGet)![1] ?? "").trim();
      } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_node_id" }, { status: 400, headers: noStore }));
      }
      if (!daemonNodeId || daemonNodeId.length > 200) {
        return withCors(req, Response.json({ ok: false, error: "invalid_node_id" }, { status: 400, headers: noStore }));
      }
      const caller = {
        authCtx: headerAuth,
        rawCredential,
        isAdmin,
        requestedNetworkId: url.searchParams.get("network_id"),
        networkRole: (networkId: string) => restCallerNetworkRole(headerAuth, networkId),
      };

      if (runtimeInstallPost && req.method === "POST") {
        const cl = Number(req.headers.get("content-length") ?? "");
        if (Number.isFinite(cl) && cl > RUNTIME_INSTALL_MAX_BODY_BYTES) {
          return withCors(req, Response.json({ ok: false, error: "payload_too_large" }, { status: 413, headers: noStore }));
        }
        let body: unknown;
        try {
          const rawText = await req.text();
          if (Buffer.byteLength(rawText, "utf8") > RUNTIME_INSTALL_MAX_BODY_BYTES) {
            return withCors(req, Response.json({ ok: false, error: "payload_too_large" }, { status: 413, headers: noStore }));
          }
          body = rawText.trim() ? JSON.parse(rawText) : null;
        } catch {
          return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400, headers: noStore }));
        }
        const enqueued = enqueueRuntimeInstallPost(caller, daemonNodeId, body);
        if (!enqueued.ok || enqueued.terminal) {
          return withCors(req, Response.json(enqueued.body, { status: enqueued.httpStatus, headers: noStore }));
        }
        const defaultWaitMs = enqueued.op === "runtime_readiness_refresh"
          ? RUNTIME_INSTALL_RECHECK_DEFAULT_WAIT_MS
          : RUNTIME_INSTALL_START_DEFAULT_WAIT_MS;
        const waitMs = clampRuntimeInstallWaitMs(url.searchParams.get("wait_ms"), defaultWaitMs);
        if (waitMs <= 0) {
          return withCors(req, Response.json(enqueued.body, { status: 200, headers: noStore }));
        }
        const waitOutcome = await waitForRulesFileResult(enqueued.doorbellRequestId, waitMs, req.signal);
        if (waitOutcome === "aborted" || req.signal.aborted) {
          return withCors(req, Response.json({ ok: false, error: "client_aborted", request_id: enqueued.installRequestId }, { status: 499, headers: noStore }));
        }
        const finalRes = readRuntimeInstallDoorbell(caller, daemonNodeId, enqueued.doorbellRequestId, enqueued.installRequestId);
        return withCors(req, Response.json(finalRes.body, { status: finalRes.httpStatus, headers: noStore }));
      }

      let requestId = "";
      try {
        requestId = decodeURIComponent(runtimeInstallGet![2] ?? "").trim();
      } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_request_id" }, { status: 400, headers: noStore }));
      }
      if (!requestId || requestId.length > 200) {
        return withCors(req, Response.json({ ok: false, error: "invalid_request_id" }, { status: 400, headers: noStore }));
      }
      const plan = prepareRuntimeInstallPoll(caller, daemonNodeId, requestId);
      if (plan.kind === "respond") {
        return withCors(req, Response.json(plan.outcome.body, { status: plan.outcome.httpStatus, headers: noStore }));
      }
      const waitMs = clampRuntimeInstallWaitMs(url.searchParams.get("wait_ms"), RUNTIME_INSTALL_POLL_DEFAULT_WAIT_MS);
      if (waitMs <= 0) {
        const snapshotRes = readRuntimeInstallDoorbell(caller, daemonNodeId, plan.doorbellRequestId, plan.installRequestId);
        return withCors(req, Response.json(snapshotRes.body, { status: snapshotRes.httpStatus, headers: noStore }));
      }
      const remainingMs = Math.max(1, RULES_REQUEST_STALE_MS - plan.ageMs + 25);
      const waitOutcome = await waitForRulesFileResult(plan.doorbellRequestId, Math.min(waitMs, remainingMs), req.signal);
      if (waitOutcome === "aborted" || req.signal.aborted) {
        return withCors(req, Response.json({ ok: false, error: "client_aborted", request_id: plan.installRequestId }, { status: 499, headers: noStore }));
      }
      const finalRes = readRuntimeInstallDoorbell(caller, daemonNodeId, plan.doorbellRequestId, plan.installRequestId);
      return withCors(req, Response.json(finalRes.body, { status: finalRes.httpStatus, headers: noStore }));
    }

    // #6140 — Digital Employee Feishu-style Profile Card (`GET /api/nodes/:node_id/profile-card`)
    // & Performance storage (`PUT /api/nodes/:node_id/performance`).
    const profileCardGet = url.pathname.match(/^\/api\/nodes\/([^/]+)\/profile-card$/);
    if (profileCardGet && req.method === "GET") {
      const noStore = { "Cache-Control": "no-store" };
      const headerAuthErr = requireAuth(req, { allowQueryToken: false });
      if (headerAuthErr) return withCors(req, headerAuthErr);
      const headerAuth = resolveRequestAuth(req, { allowQueryToken: false });
      const headerScope = resolveRestNetworkScope(url.searchParams.get("network_id"), headerAuth, isAdmin);
      let ref = "";
      try {
        ref = decodeURIComponent(profileCardGet[1] ?? "").trim();
      } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_node_id" }, { status: 400, headers: noStore }));
      }
      if (!ref || ref.length > 200) {
        return withCors(req, Response.json({ ok: false, error: "invalid_node_id" }, { status: 400, headers: noStore }));
      }
      const waitMs = clampProfileCardWaitMs(url.searchParams.get("wait_ms"), PROFILE_CARD_LIVE_WAIT_DEFAULT_MS);
      const refresh = url.searchParams.get("refresh") === "1";
      const out = await getNodeProfileCard({
        ref,
        scope: headerScope,
        refresh,
        waitMs,
        signal: req.signal,
      });
      return withCors(req, Response.json(out.body, { status: out.httpStatus, headers: noStore }));
    }

    const nodePerfPut = url.pathname.match(/^\/api\/nodes\/([^/]+)\/performance$/);
    if (nodePerfPut && req.method === "PUT") {
      const noStore = { "Cache-Control": "no-store" };
      const headerAuthErr = requireAuth(req, { allowQueryToken: false });
      if (headerAuthErr) return withCors(req, headerAuthErr);
      const headerAuth = resolveRequestAuth(req, { allowQueryToken: false });
      const rawCredential = requestToken(req, { allowQueryToken: false });
      const headerScope = resolveRestNetworkScope(url.searchParams.get("network_id"), headerAuth, isAdmin);
      let ref = "";
      try {
        ref = decodeURIComponent(nodePerfPut[1] ?? "").trim();
      } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_node_id" }, { status: 400, headers: noStore }));
      }
      if (!ref || ref.length > 200) {
        return withCors(req, Response.json({ ok: false, error: "invalid_node_id" }, { status: 400, headers: noStore }));
      }
      const cl = Number(req.headers.get("content-length") ?? "");
      if (Number.isFinite(cl) && cl > PERFORMANCE_MAX_BODY_BYTES) {
        return withCors(req, Response.json({ ok: false, error: "payload_too_large" }, { status: 413, headers: noStore }));
      }
      let rawBody: unknown;
      try {
        const rawText = await req.text();
        if (Buffer.byteLength(rawText, "utf8") > PERFORMANCE_MAX_BODY_BYTES) {
          return withCors(req, Response.json({ ok: false, error: "payload_too_large" }, { status: 413, headers: noStore }));
        }
        rawBody = rawText.trim() ? JSON.parse(rawText) : null;
      } catch {
        return withCors(req, Response.json({ ok: false, error: "invalid_json" }, { status: 400, headers: noStore }));
      }
      const out = putNodePerformance({
        ref,
        auth: headerAuth,
        rawCredential,
        isAdmin,
        requestedNetworkId: url.searchParams.get("network_id"),
        scope: headerScope,
        networkRole: (networkId: string) => restCallerNetworkRole(headerAuth, networkId),
        rawBody,
        clientIp: getClientIP(req, server),
      });
      return withCors(req, Response.json(out.body, { status: out.httpStatus, headers: noStore }));
    }

    // #6119 — Ultra-lightweight read-only live flow for Org Architecture Graph (ETag 304 + redacted previews + real deliverables + edge aggregation).
    if (url.pathname === "/api/org/live-flow" && req.method === "GET") {
      const parsed = parseOrgLiveFlowQuery(url.searchParams);
      if (!parsed.ok) {
        return withCors(req, Response.json({ ok: false, error: parsed.error }, { status: 400 }));
      }
      const only = url.searchParams.get("execution_only") === "1";
      const target = only ? url.searchParams.get("to_name")?.trim() || undefined : undefined;
      const counts = url.searchParams.get("include_execution") === "1"
        ? executionProjection(db, restScope, url.searchParams, !!restAuth?.userId && !restAuth.networkId && isHumanToken(restAuth.tokenId), target)
        : {};
      // SSE wake-ups need counters only. No event scan or previews on this path.
      const payload = only ? { ok: true } : queryOrgLiveFlow(db, restScope, parsed.params);
      return withCors(req, conditionalJson(req, { ...payload, ...counts }, { cache: false }));
    }

    // #6130 / #6158 — Ultra-lightweight read-only "Needs You" human attention inbox (optional ?kind=, fair slice, ETag 304 + strict human/role/tenant isolation).
    if (url.pathname === "/api/needs-you" && req.method === "GET") {
      if (!restAuth?.userId) return withCors(req, Response.json({ ok: false, error: "auth_required" }, { status: 401 }));
      if (restAuth.networkId || !isHumanToken(restAuth.tokenId)) return userTokenRequired(req);
      const parsed = validateNeedsYouQuery(url.searchParams);
      if (!parsed.ok) {
        return withCors(req, Response.json({ ok: false, error: parsed.error }, { status: 400 }));
      }
      const payload = queryNeedsYou(db, restScope, {
        userId: restAuth.userId,
        username: restAuth.username,
        isAdmin,
        networkRole: (networkId) => restCallerNetworkRole(restAuth, networkId),
      }, parsed.params);
      return withCors(req, conditionalJson(req, payload, { cache: false }));
    }

    if (url.pathname === "/api/tasks") {
      const taskId = url.searchParams.get("task_id");
      const rawParentTaskId = url.searchParams.get("parent_task_id");
      let visibleParent: { task_id: string; network_id: string | null } | null = null;
      if (rawParentTaskId !== null) {
        const trimmedParent = rawParentTaskId.trim();
        if (!trimmedParent || trimmedParent.length > 200) {
          return withCors(req, Response.json({ ok: false, error: "invalid_parent_task_id" }, { status: 400 }));
        }
        visibleParent = findVisibleParentTask(db, restScope, trimmedParent);
        if (!visibleParent) {
          return withCors(req, Response.json({ ok: false, error: "task_not_found", task_id: trimmedParent }, { status: 404 }));
        }
      }
      const status = url.searchParams.get("status");
      const toName = url.searchParams.get("to_name");
      const fromName = url.searchParams.get("from_name");
      const rawBefore = url.searchParams.get("before");
      const before = rawBefore === null ? null : normalizeTaskBeforeCursor(rawBefore);
      if (rawBefore !== null && before === null) {
        return withCors(req, Response.json({ ok: false, error: "invalid_before" }, { status: 400 }));
      }
      const rawBeforeTaskId = url.searchParams.get("before_task_id");
      const beforeTaskId = rawBeforeTaskId === null ? null : normalizeTaskBeforeTaskId(rawBeforeTaskId);
      if (rawBeforeTaskId !== null && (before === null || beforeTaskId === null)) {
        return withCors(req, Response.json({ ok: false, error: "invalid_before_task_id" }, { status: 400 }));
      }
      const limit = Math.min(Number(url.searchParams.get("limit")) || 50, 200);
      // #248 — opt-out of the stats GROUP-BY scan. The dashboard chat panel
      // never consumes `stats`; it's a global per-status table scan that
      // dominates the request time on a large DB (270 MB / many tasks).
      // Existing callers that don't pass `skip_stats=1` get the same
      // {ok, tasks, count, stats} shape — backwards-compatible.
      const skipStats = url.searchParams.get("skip_stats") === "1";

      let sql = `SELECT ${TASK_REST_SELECT} FROM tasks WHERE 1=1`;
      const params: any[] = [];
      sql = addAgentTimelineScope(sql, params, restScope, { from: "from_name", to: "to_name", fromNodeId: "from_node_id", toNodeId: "to_node_id" });
      if (taskId) { sql += ` AND task_id = ?${params.length + 1}`; params.push(taskId); }
      if (visibleParent) {
        sql += ` AND parent_task_id = ?${params.length + 1}`;
        params.push(visibleParent.task_id);
        if (visibleParent.network_id !== null) {
          sql += ` AND network_id = ?${params.length + 1}`;
          params.push(visibleParent.network_id);
        } else {
          sql += " AND network_id IS NULL";
        }
      }
      if (status) { sql += ` AND status = ?${params.length + 1}`; params.push(status); }
      if (toName) { sql += ` AND to_name = ?${params.length + 1}`; params.push(toName); }
      if (fromName) { sql += ` AND from_name = ?${params.length + 1}`; params.push(fromName); }
      if (before && beforeTaskId) {
        const createdAtParam = params.length + 1;
        const taskIdParam = params.length + 2;
        sql += ` AND (created_at < ?${createdAtParam} OR (created_at = ?${createdAtParam} AND task_id < ?${taskIdParam}))`;
        params.push(before, beforeTaskId);
      } else if (before) {
        sql += ` AND created_at < ?${params.length + 1}`;
        params.push(before);
      }
      sql += ` ORDER BY created_at DESC, task_id DESC LIMIT ?${params.length + 1}`;
      params.push(limit);

      const rows = db.all<any>(sql, ...params).map((row: any) =>
        overlayTaskStageFromMemory(
          typeof row.network_id === "string" ? row.network_id : null,
          withTaskAttachmentSummary(withBusyElapsed(row)),
        ),
      );
      attachTaskQueues(rows);
      // Existing desktop clients implement their one-task detail read as
      // `/api/tasks?task_id=…&limit=1`. Keep broad list responses lean, but
      // enrich that exact-detail shape as well as `/api/tasks/:id`.
      if (taskId) {
        for (const row of rows) {
          row.late_replies = listTaskLateReplies(db, String(row.task_id), typeof row.network_id === "string" ? row.network_id : null);
        }
      }
      // 2026-11-23 —— 聊天页入站/出站轮询都走这里（to_name / from_name），加内容哈希 ETag：
      // 任何会改变响应的状态（status / result / acked / late_replies / created_at…）变了 ETag 必变；
      // 没变且客户端带 If-None-Match ⇒ 304 空体（省掉 691KB 正文与 ~48ms gzip）。
      if (skipStats) {
        const counts = toName && !fromName && !status && !taskId && !before && url.searchParams.get("include_execution") === "1"
          ? executionProjection(db, restScope, url.searchParams, !!restAuth?.userId && !restAuth.networkId && isHumanToken(restAuth.tokenId), toName)
          : {};
        return withCors(req, conditionalJson(req, { ok: true, tasks: rows, count: rows.length, ...counts }, { cache: false }));
      }
      const statsParams: any[] = [];
      let statsSql = "SELECT status, COUNT(*) as count FROM tasks WHERE 1=1";
      statsSql = addAgentTimelineScope(statsSql, statsParams, restScope, { from: "from_name", to: "to_name", fromNodeId: "from_node_id", toNodeId: "to_node_id" });
      statsSql += " GROUP BY status";
      const stats = db.all<any>(statsSql, ...statsParams);
      return withCors(req, conditionalJson(req, { ok: true, tasks: rows, count: rows.length, stats }, { cache: false }));
    }

    // ── REST: recent completions ──
    if (url.pathname === "/api/completions") {
      const since = url.searchParams.get("since") ?? new Date(Date.now() - 86400000).toISOString();
      const params: any[] = [since];
      let sql = `SELECT ${COMPLETION_REST_SELECT} FROM completions WHERE completed_at >= ?1`;
      sql = addNetworkScope(sql, params, restScope);
      sql += " ORDER BY completed_at DESC LIMIT 100";
      const rows = db.all(sql, ...params);
      return withCors(req, Response.json({ ok: true, completions: rows }));
    }

    // #2946 —— 未匹配的 /api/* 必须 404，而不是 200 + 帮助页。
    // 现场：带 token 打 /api/lang/status（不存在）→ 200 + 652B 帮助文本，
    // 四个不同的假路径返回完全相同的字节 ⇒ 探针把「端点改名/拼错」读成「正常」。
    // 这与 #2559（401 被伪装成空数据）同类：错误被伪装成成功。
    // 根路径 / 仍然返回帮助页（那是给人/curl 看的入口说明）。
    if (url.pathname.startsWith("/api/")) {
      return withCors(req, Response.json(
        { ok: false, error: "not_found", path: url.pathname },
        { status: 404 },
      ));
    }

    return withCors(req, new Response(
      `CommHub MCP Server v${SERVER_VERSION} (Streamable HTTP + SSE Push)

Endpoints:
  POST /mcp               - MCP Streamable HTTP (for Claude Code / Codex)
  GET  /events/:session   - SSE realtime push (Agent subscribes here)
  GET  /health            - Health check
  GET  /api/status        - All sessions (auth required)
  POST /api/task          - Send task via REST (auth required)
  GET  /api/tasks         - Tasks table (V2) (auth required)
  GET  /api/completions   - Recent completions (auth required)
  GET  /api/tmux/:name    - Capture tmux pane output (${TMUX_ENABLED ? "admin + localhost/allowlist required" : "disabled"})
  POST /api/tmux/:name/send - Send keys to tmux (${TMUX_ENABLED ? "admin + localhost/allowlist required" : "disabled"})

Security: ${SECURITY_LABEL}
`,
      { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8" } }   // #426
    ));
        })();
        if (bodyLimitExceeded) {
          if (cappedRawReader) {
            let drained = 0;
            const maxTailDrain = 4 * 1024 * 1024;
            try {
              while (drained < maxTailDrain) {
                const { done, value } = await cappedRawReader.read();
                if (done) break;
                drained += value?.byteLength ?? 0;
              }
              if (drained >= maxTailDrain) void cappedRawReader.cancel().catch(() => {});
            } catch {}
            try { cappedRawReader.releaseLock(); } catch {}
          }
          return uploadEarlyReject(rawReq, Response.json({ ok: false, error: "payload_too_large" }, { status: 413 }));
        }
        return res;
      } catch (err) {
        if (bodyLimitExceeded || err instanceof PayloadTooLargeError) {
          if (cappedRawReader) {
            let drained = 0;
            const maxTailDrain = 4 * 1024 * 1024;
            try {
              while (drained < maxTailDrain) {
                const { done, value } = await cappedRawReader.read();
                if (done) break;
                drained += value?.byteLength ?? 0;
              }
              if (drained >= maxTailDrain) void cappedRawReader.cancel().catch(() => {});
            } catch {}
            try { cappedRawReader.releaseLock(); } catch {}
          }
          return uploadEarlyReject(rawReq, Response.json({ ok: false, error: "payload_too_large" }, { status: 413 }));
        }
        throw err;
      }
    };
    // 2026-09-16 —— 所有 JSON/文本响应在客户端要求时 gzip(见 http-gzip.ts);SSE/流式/二进制原样。
    // 2026-09-30 —— 每个请求的路由形状 + 耗时进内存环(route-timing.ts),GET /api/stats/routes 看谁在吃 CPU。
    return recordRouteTiming(req, performance.now(), await maybeGzipResponse(req, await logAuthRejection(req, explainExpiredSession(req, await dispatchInner()), { requestToken, tokenRejectionInfo: tokenRejectionWithId })));
  },

  // ── WebSocket handler for tmux terminal streaming ──
  websocket: {
    open(ws) {
      const { tmuxName, userId, tokenId } = ws.data as unknown as TerminalData;
      // A revocation may have committed between upgrade and open.
      if (!db.get(`SELECT 1 FROM api_tokens t JOIN users u ON u.user_id = t.user_id
        WHERE t.token_id = ?1 AND t.user_id = ?2 AND t.revoked_at IS NULL AND t.network_id IS NULL
        AND u.status = 'active' AND u.role = 'admin'`, tokenId, userId)) {
        ws.close(1008, "session-revoked");
        return;
      }
      console.log(`[ws] tmux terminal opened: ${tmuxName}`);
      let lastOutput = "";

      // Poll capture-pane every 200ms and send diffs
      const interval = setInterval(async () => {
        try {
          const proc = Bun.spawn(["tmux", "capture-pane", "-t", tmuxName, "-p", "-e"], {
            stdout: "pipe", stderr: "pipe",
          });
          const output = await new Response(proc.stdout).text();
          const code = await proc.exited;
          if (code !== 0) return;

          if (output !== lastOutput) {
            lastOutput = output;
            if (terminals.has(ws)) ws.send(JSON.stringify({ type: "output", data: output }));
          }
        } catch { /* session gone */ }
      }, 200);

      terminals.set(ws, { userId, interval });

      // Send initial capture immediately
      (async () => {
        try {
          const proc = Bun.spawn(["tmux", "capture-pane", "-t", tmuxName, "-p", "-e"], {
            stdout: "pipe", stderr: "pipe",
          });
          const output = await new Response(proc.stdout).text();
          const code = await proc.exited;
          if (code === 0) {
            lastOutput = output;
            if (terminals.has(ws)) ws.send(JSON.stringify({ type: "output", data: output }));
          } else {
            const err = await new Response(proc.stderr).text();
            if (terminals.has(ws)) ws.send(JSON.stringify({ type: "error", data: err.trim() || "tmux session not found" }));
          }
        } catch (e) {
          if (terminals.has(ws)) ws.send(JSON.stringify({ type: "error", data: (e as Error).message }));
        }
      })();
    },

    async message(ws, message) {
      if (!terminals.has(ws)) return;
      const { tmuxName } = ws.data as unknown as { tmuxName: string };
      try {
        const msg = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message));

        if (msg.type === "input" && typeof msg.data === "string") {
          // Send individual characters/sequences via send-keys
          const proc = Bun.spawn(["tmux", "send-keys", "-t", tmuxName, "-l", msg.data], {
            stdout: "pipe", stderr: "pipe",
          });
          await proc.exited;
        } else if (msg.type === "key" && typeof msg.data === "string") {
          // Send special key names (Enter, C-c, etc.)
          const proc = Bun.spawn(["tmux", "send-keys", "-t", tmuxName, msg.data], {
            stdout: "pipe", stderr: "pipe",
          });
          await proc.exited;
        } else if (msg.type === "resize" && msg.cols && msg.rows) {
          // Resize tmux pane
          Bun.spawn(["tmux", "resize-window", "-t", tmuxName, "-x", String(msg.cols), "-y", String(msg.rows)], {
            stdout: "pipe", stderr: "pipe",
          });
        }
      } catch { /* ignore malformed messages */ }
    },

    close(ws) {
      const { tmuxName } = ws.data as unknown as { tmuxName: string };
      console.log(`[ws] tmux terminal closed: ${tmuxName}`);
      const entry = terminals.get(ws);
      if (entry) { clearInterval(entry.interval); terminals.delete(ws); }
    },
  },
});
boundLocalPort = served.port ?? boundLocalPort;
return served;
} // end bootServer

// ── Explicit startup (#438 corrective / 通信龙派单) ──────────────────
//
// Importing this module NO LONGER binds a port. The two failure modes
// this design dodges, both field-verified:
//
//   1. `if (import.meta.main)` guard — the published package's process
//      entry is bin/commhub.ts which DYNAMICALLY imports this module, so
//      import.meta.main is always false there: the process comes up but
//      listens on nothing (#438 review finding; would have shipped dead).
//   2. Module-level `export const server = bootServer()` side effect —
//      fixes (1) but makes EVERY import bind a port: tooling scripts,
//      typechecks, and unrelated tests all grab the port by accident.
//
// The contract instead: bin/commhub.ts (and anything else that wants a
// running hub) calls `startHub()` explicitly. Tests that need a private
// throwaway instance keep using `bootServer({ port: 0 })`, which stays
// side-effect-free (no sweepers / signal handlers / banner).
//
// startHub is SINGLE-SHOT and observable: a second call throws with the
// first boot's coordinates rather than silently no-op'ing — "I thought I
// started it but nothing happened" is the same failure family as (1)
// (承 通信测试马 verification design requirement).

let startedHub: { server: ReturnType<typeof Bun.serve>; startedAt: string } | null = null;

/** The hub instance startHub() booted, or null before startHub() runs.
 *  Read-only introspection for diagnostics; do not boot through this. */
export function getStartedHub(): { server: ReturnType<typeof Bun.serve>; startedAt: string } | null {
  return startedHub;
}

export function startHub(opts?: { port?: number; hostname?: string }): ReturnType<typeof Bun.serve> {
  if (startedHub) {
    throw new Error(
      `startHub() already ran at ${startedHub.startedAt} (listening on ` +
      `${startedHub.server.hostname}:${startedHub.server.port}) — it is single-shot ` +
      `by design (sweepers + signal handlers must register exactly once). ` +
      `For an additional throwaway instance use bootServer({ port: 0 }).`
    );
  }
  // The scheduler needs the occurrence claim + task creation to be one
  // transaction. On an adapter whose transaction() is not atomic, refuse
  // before opening a listening socket instead of running an unsafe
  // scheduler.
  assertScheduledTaskBackendSupported();
  const server = bootServer(opts);

  // Round-2/4 review ② — periodic retention sweep + incremental VACUUM.
  // Sweeps every hour by default. Operators can disable any single table
  // by setting COMMHUB_RETENTION_*_DAYS to a negative value, or shorten
  // the sweep window via COMMHUB_RETENTION_SWEEP_MINUTES.
  const sweepIntervalMinutes = Number(process.env.COMMHUB_RETENTION_SWEEP_MINUTES);
  const sweepIntervalMs = Number.isFinite(sweepIntervalMinutes) && sweepIntervalMinutes > 0
    ? sweepIntervalMinutes * 60 * 1000
    : 60 * 60 * 1000;
  const retentionSweeperTimer = startRetentionSweeper(sweepIntervalMs);

  // #2596 —— 空白 node 行（注册失败留下的空壳：runtime/hostname/config_path 全空、
  // 没有 session）会让组织架构页出现“重复名字”。启动跑一次 + 每天一次。
  // 判据写死在 empty-node-sweeper.ts：只删够旧、无身份、无 session 的行；删前把整行 JSON 打进日志。
  const sweepEmptyNodes = () => {
    try {
      const r = sweepEmptyNodeRows();
      if (r.deleted > 0) {
        console.log(`[patrol] removed ${r.deleted} empty placeholder node row(s) older than ${r.ageDays}d`);
      }
    } catch (e: any) {
      console.log(`[patrol] empty node sweep failed: ${e?.message ?? e}`);
    }
  };
  setImmediate(sweepEmptyNodes);

  // B 止血（负责人 2026-11-20）：acked 但窗口内没有任何回复 ⇒ 回退未读并留痕。
  // 口径 ①：以「该 alias 在窗口内是否产生过回复」为投递证据，纯 Hub 侧可算。
  const ACKED_UNCONFIRMED_WINDOW_MS = 10 * 60 * 1000;
  const ackedSweep = () => {
    try {
      for (const r of sweepUnconfirmed(Date.now(), ACKED_UNCONFIRMED_WINDOW_MS)) {
        const params: any[] = [r.messageId];
        let sql = "UPDATE inbox SET acked = 0 WHERE id = ?1 AND acked = 1";
        sql = addNetworkScope(sql, params, r.networkId ? { kind: "network", networkId: r.networkId } as any : null as any);
        try { db.run(sql, ...params); } catch { db.run("UPDATE inbox SET acked = 0 WHERE id = ?1 AND acked = 1", r.messageId); }
        console.log(`[commhub acked-unconfirmed] ${r.alias}: ${r.messageId.slice(0, 8)} 签收后 ${Math.round((Date.now() - r.ackedAtMs) / 60000)} 分钟无回复 ⇒ 已回退未读`);
        try { pushEvent(r.alias, { type: "acked_unconfirmed", message_id: r.messageId, waited_ms: Date.now() - r.ackedAtMs }, r.networkId); } catch {}
      }
    } catch (e: any) {
      console.log(`[commhub acked-unconfirmed] sweep failed: ${e?.message ?? e}`);
    }
  };
  const ackedSweepTimer = setInterval(timedJob("acked-sweep", ackedSweep), 60 * 1000);
  const emptyNodeGcTimer = setInterval(timedJob("empty-node-gc", sweepEmptyNodes), 24 * 60 * 60 * 1000);

  // ANet Hub Phase 2/3 — proactive TTL expiry sweep + SSE push for elapsed secret grants.
  const secretGrantTtlSweep = () => {
    try {
      const { notices } = sweepExpiredSecretGrants();
      for (const n of notices) {
        try {
          pushEvent(n.alias, { type: "secret_grants_sync", grant_id: n.grantId, vault_key: n.vaultKey, action: "expire" }, n.networkId);
        } catch {}
      }
    } catch (e: any) {
      console.log(`[commhub secret-grants-ttl] sweep failed: ${e?.message ?? e}`);
    }
  };
  const secretGrantTtlSweepTimer = setInterval(timedJob("secret-grants-ttl", secretGrantTtlSweep), 30 * 1000);
  secretGrantTtlSweepTimer.unref?.();

  // Orphaned external direct-upload `.index/<file_id>.json` (`status: "pending"`, >24h) GC.
  // Runs async-chunked so scanning large `.index/` directories never stalls the event loop.
  let pendingUploadGcRunning = false;
  const sweepPendingUploads = () => {
    if (pendingUploadGcRunning) return;
    pendingUploadGcRunning = true;
    void sweepStalePendingUploads({
      deleteRemoteObject: (entry) => deleteExternalStorageObject(entry.network_id, entry.storage),
    })
      .then((r) => {
        if (r.deleted > 0 || r.remoteFailed > 0) {
          console.log(`[commhub pending-upload-gc] removed ${r.deleted} orphaned pending index file(s) older than ${r.ageHours}h (scanned=${r.scanned}, remoteDeleted=${r.remoteDeleted}, remoteFailed=${r.remoteFailed})`);
        }
      })
      .catch((e: any) => {
        console.log(`[commhub pending-upload-gc] sweep failed: ${e?.message ?? e}`);
      })
      .finally(() => {
        pendingUploadGcRunning = false;
      });
  };
  const pendingUploadGcBootTimer = setTimeout(sweepPendingUploads, 60 * 1000);
  (pendingUploadGcBootTimer as any)?.unref?.();
  const pendingUploadGcTimer = setInterval(timedJob("pending-upload-gc", sweepPendingUploads), 60 * 60 * 1000);

  // #2614 —— 事件循环停顿监测。放这里是因为 startHub() 才是“真的在跑一个 Hub”
  // 的入口（测试用 bootServer() 不会背这个 timer）。停顿日志与
  // `[commhub retention]` / `[commhub slow-sql]` 共用前缀族，便于一次 grep 出
  // “同一秒里 retention 跑了 10 秒 + 有两百个请求在排队”。
  // 2026-11-23 —— 归因：每个 tick 抽干一次「本窗口按路由累计的耗时」，停顿日志带上前 5 条。
  // 抽干只做清空，排序/取前 N 只在真停顿那次做，正常 tick 没有额外排序开销。
  const eventLoopLagTimer = startEventLoopLagMonitor({ tickRoutes: takeTickRouteCosts });

  // #2664 —— 两个历史回填（node_id 映射 / task_terminal_events）原来在 import 阶段跑，
  // 生产实测合计约 3.5 秒，正好落在会话重连风暴窗口里。现在等监听稳定后再跑：
  // 它们只修历史缺口，新行由触发器实时写入。
  const deferredBackfillTimer = setTimeout(() => {
    void (async () => {
      try {
        const r = await runDeferredBootBackfills();
        console.log(`[commhub] deferred boot backfills: node_id=${r.nodeIdsMs}ms terminal_events=${r.terminalEventsMs}ms chunks=${r.chunks}`);
      } catch (e: any) {
        console.error(`[commhub] deferred boot backfills failed: ${e?.message || e}`);
      }
    })();
  }, Number(process.env.COMMHUB_BOOT_BACKFILL_DELAY_MS) >= 0 ? Number(process.env.COMMHUB_BOOT_BACKFILL_DELAY_MS) : 15_000);
  (deferredBackfillTimer as any)?.unref?.();

  // #2571（第三轮）—— 每个目标自己的投递延迟 p99 基线，供 delivered_stale 判据使用。
  // 生产库上重算一次约 0.46s（116k tasks / 7 天窗口），所以只每小时一次、且与 retention 错开。
  // 失败不影响任何请求路径：基线表只是缓存，读不到就退回全局阈值。
  const refreshBaseline = () => {
    try {
      const r = refreshAliasBaseline();
      if (r.rows > 0) console.log(`[commhub alias-baseline] refreshed ${r.rows} alias(es)`);
    } catch (e: any) {
      console.error(`[commhub alias-baseline] refresh failed: ${e?.message || e}`);
    }
  };
  refreshBaseline();
  const aliasBaselineTimer = setInterval(timedJob("alias-baseline", refreshBaseline), 60 * 60 * 1000);

  // Round-2/4 review ③ — stale session sweeper (coexists with the
  // retention sweeper above; different concerns + different cadences).
  // Replaces the per-request UPDATE in GET /api/status (+ /api/servers,
  // /api/server-detail/*, MCP get_all_status). Each of those endpoints
  // used to run UPDATE on the sessions table just to maintain the
  // derived `offline` status; with the dashboard polling fast that was
  // 99% no-op write-amp under hot read paths. Now done globally once
  // every COMMHUB_STALE_SWEEP_SECONDS (default 60s).
  const staleSweeperTimer = startStaleSessionSweeper();

  // #2840 —— 节点「假活」告警：连续 5 次确定性失败（缺环境变量 / 二进制缺失 / 登录失效）
  // 给节点主人发一条一次性通知。校准见 node-failure-alert.ts 头注释：
  // 只算确定性错误时 7 天 6 条（0.9/天）；把 timeout 也算进去会变成 35 条。
  const nodeFailureAlertMs = Number(process.env.COMMHUB_NODE_FAILURE_ALERT_MS) > 0
    ? Number(process.env.COMMHUB_NODE_FAILURE_ALERT_MS) : 5 * 60 * 1000;
  const nodeFailureAlertTimer = setInterval(timedJob("node-failure-alert", () => {
    try {
      const r = scanNodeFailureAlerts();
      if (r.alerts > 0) console.log(`[commhub node-failure-alert] sent ${r.alerts} alert(s): ${r.nodes.join(", ")}`);
    } catch (e: any) {
      console.log(`[commhub node-failure-alert] failed: ${e?.message ?? e}`);
    }
    // #2964 —— 「在线但干不了活」：登录失效的节点一条任务都不会接，连续失败那条路不会触发。
    try {
      const b = scanModelAuthBlockedNodes();
      if (b.alerts > 0) console.log(`[commhub node-auth-blocked-alert] sent ${b.alerts} alert(s): ${b.nodes.join(", ")}`);
    } catch (e: any) {
      console.log(`[commhub node-auth-blocked-alert] failed: ${e?.message ?? e}`);
    }
  }), nodeFailureAlertMs);
  (nodeFailureAlertTimer as any).unref?.();

  // #2880 —— 空转排程巡检：默认**只记录**「本来会被暂停哪些」，不动作。
  // 开启 COMMHUB_SCHEDULE_STARVED_AUTOPAUSE=1 才真暂停（判据见 schedule-starved.ts 头注释）。
  // 与告警分开：告警解决「没人知道」，这里解决「知道了但一直不停」。
  // 🔴 「只在候选集合变化时打一行」——每 5 分钟打一次等于 288 行/天，
  //    那正是这套机制要治的噪音（2026-10-28 上线 15 分钟就打了 8 行才被发现）。
  let lastStarvedKey = "";
  const scheduleStarvedTimer = setInterval(timedJob("schedule-starved", () => {
    try {
      const r = scanStarvedSchedules();
      if (r.paused.length > 0) {
        console.log(`[commhub schedule-starved] paused ${r.paused.length}: ${r.paused.join(", ")}`);
      } else {
        const key = r.candidates.slice().sort().join(",");
        if (r.candidates.length > 0 && key !== lastStarvedKey) {
          console.log(`[commhub schedule-starved] would pause ${r.candidates.length} (autopause off): ${r.candidates.join(", ")}`);
        } else if (r.candidates.length === 0 && lastStarvedKey !== "") {
          console.log(`[commhub schedule-starved] 候选已清空（之前 ${lastStarvedKey.split(",").length} 个）`);
        }
        lastStarvedKey = key;
      }
    } catch (e: any) {
      console.log(`[commhub schedule-starved] failed: ${e?.message ?? e}`);
    }
  }), nodeFailureAlertMs);
  (scheduleStarvedTimer as any).unref?.();

  // #2880 —— 节点级「不可服务」检测：窗口内忙类失败多、成功为零 ⇒ 这个节点现在投进去必然白等。
  // 与排程级分开：排程是「某条排程该停」，这里是「某台节点该暂时不投」。
  // 默认只记录；开启 COMMHUB_NODE_BUSY_CIRCUIT=1 才用于派发判断。
  let lastCircuitKey = "";
  const nodeBusyCircuitTimer = setInterval(timedJob("node-busy-circuit", () => {
    try {
      const r = scanNodeBusyCircuit();
      if (!r.enabled) {
        const key = r.tripped.slice().sort().join(",");
        if (r.tripped.length > 0 && key !== lastCircuitKey) {
          console.log(`[commhub node-busy-circuit] would trip ${r.tripped.length} in ${r.windowHours}h (circuit off): ${r.tripped.join(", ")}`);
        } else if (r.tripped.length === 0 && lastCircuitKey !== "") {
          console.log(`[commhub node-busy-circuit] 候选已清空（之前 ${lastCircuitKey.split(",").length} 个）`);
        }
        lastCircuitKey = key;
      }
    } catch (e: any) {
      console.log(`[commhub node-busy-circuit] failed: ${e?.message ?? e}`);
    }
  }), nodeFailureAlertMs);
  (nodeBusyCircuitTimer as any).unref?.();

  // #476 — the two legacy module-level intervals, now owned by startHub
  // like every other periodic job: rate-limit map cleanup (memory only)
  // and task expiration patrol (writes DB — must never run on import).
  // Periods env-overridable so tests can observe a real firing without
  // waiting minutes (mirrors COMMHUB_RETENTION_SWEEP_MINUTES above).
  const rateLimitSweepMs = Number(process.env.COMMHUB_RATELIMIT_SWEEP_MS) > 0
    ? Number(process.env.COMMHUB_RATELIMIT_SWEEP_MS) : 300000;
  const taskPatrolMs = Number(process.env.COMMHUB_TASK_PATROL_MS) > 0
    ? Number(process.env.COMMHUB_TASK_PATROL_MS) : 5 * 60 * 1000;
  const deliveredStalePatrolMs = Number(process.env.COMMHUB_DELIVERED_STALE_PATROL_MS) > 0
    ? Number(process.env.COMMHUB_DELIVERED_STALE_PATROL_MS) : 5 * 1000;
  const rateLimitSweepTimer = setInterval(timedJob("ratelimit-sweep", sweepStaleRateLimits), rateLimitSweepMs);
  const taskPatrolTimer = setInterval(() => { timedJob("task-expiry-patrol", patrolExpiredTasks)(); timedJob("task-orphan-patrol", patrolOrphanTasks)(); }, taskPatrolMs);
  patrolDeliveredStaleTasks();
  const deliveredStalePatrolTimer = setInterval(timedJob("delivered-stale-patrol", patrolDeliveredStaleTasks), deliveredStalePatrolMs);
  const scheduledTaskTimer = startScheduledTaskScheduler();
  // #492 —— 任务到期提醒(默认每 10 分钟;COMMHUB_DUE_REMINDERS=0 关掉)。bootServer 不起它,测试按需直接调 runDueReminders。
  const dueReminderTimer = startDueReminderTimer();
  // #6074 —— OpenCode V2 Provider 短生命周期加密请求：启动时清历史残留过期密文 + 30s 周期兜底 sweep（配合单请求 unref timer）。
  const ocV2ProviderSweepTimer = startOpenCodeV2ProviderSweepTimer();

  // The Bun.serve socket is what keeps the process alive; the periodic
  // jobs must not — otherwise a test (or a future caller) that stops the
  // server would still hang on live intervals it cannot reach.
  (retentionSweeperTimer as any)?.unref?.();
  (emptyNodeGcTimer as any)?.unref?.();
  (pendingUploadGcTimer as any)?.unref?.();
  (eventLoopLagTimer as any)?.unref?.();
  (aliasBaselineTimer as any)?.unref?.();
  (staleSweeperTimer as any)?.unref?.();
  (rateLimitSweepTimer as any)?.unref?.();
  (taskPatrolTimer as any)?.unref?.();
  (deliveredStalePatrolTimer as any)?.unref?.();
  (scheduledTaskTimer as any)?.unref?.();
  (dueReminderTimer as any)?.unref?.();
  (ocV2ProviderSweepTimer as any)?.unref?.();

  // ── Graceful shutdown ───────────────────────────────
  function shutdown() {
    console.log("[commhub] shutting down...");
    clearInterval(retentionSweeperTimer);
    clearInterval(emptyNodeGcTimer);
    clearTimeout(pendingUploadGcBootTimer);
    clearInterval(pendingUploadGcTimer);
    clearInterval(eventLoopLagTimer);
    clearInterval(aliasBaselineTimer);
    clearTimeout(deferredBackfillTimer);
    clearInterval(staleSweeperTimer);
    clearInterval(nodeFailureAlertTimer);
    clearInterval(rateLimitSweepTimer);
    clearInterval(taskPatrolTimer);
    clearInterval(deliveredStalePatrolTimer);
    clearInterval(scheduledTaskTimer);
    if (dueReminderTimer) clearInterval(dueReminderTimer);
    clearInterval(ocV2ProviderSweepTimer);
    db.close();
    process.exit(0);
  }
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  // Banner reports the ACTUAL bound address (matters for port 0).
  const bHost = server.hostname ?? HOST;
  const bPort = server.port ?? PORT;
  console.log(`
╔══════════════════════════════════════════════════╗
║   CommHub MCP Server v${SERVER_VERSION}                     ║
║   Transport: Streamable HTTP (Bun native)         ║
║   Security: ${SECURITY_LABEL}${" ".repeat(Math.max(0, 33 - SECURITY_LABEL.length))}║
║   Tmux: ${TMUX_ENABLED ? "ENABLED (admin + localhost/allowlist)" : "DISABLED (set COMMHUB_ENABLE_TMUX=1)"}${" ".repeat(Math.max(0, TMUX_ENABLED ? 0 : 2))}║
║                                                   ║
║   MCP:    http://${bHost}:${bPort}/mcp                 ║
║   REST:   http://${bHost}:${bPort}/api                 ║
║   Health: http://${bHost}:${bPort}/health               ║
╚══════════════════════════════════════════════════╝
`);

  // RFC-028 P1 boot banner — vault key configuration status.
  // F2 invariant: hub MUST boot regardless of vault state. Banner-only
  // (informational), fire-and-forget so startHub stays synchronous;
  // errors are raised lazily at vault op time. needsKeyToOp=true means
  // the operator should set ANET_HUB_SECRET_VAULT_KEY before
  // vault/provider features will work.
  import("./vault.js").then(({ vaultStatusForBoot }) => {
    const s = vaultStatusForBoot();
    if (s.needsKeyToOp) {
      console.warn("[rfc-028 vault] ⚠️  network_secrets/providers have data BUT ANET_HUB_SECRET_VAULT_KEY is unset — vault ops will throw vault_master_key_missing until you set the env. Generate one: `openssl rand -hex 32` (must match the key used at write time).");
    } else if (s.configured) {
      console.log(`[rfc-028 vault] master key configured (tables_have_data=${s.tablesHaveData})`);
    } else {
      console.log("[rfc-028 vault] master key not set + no vault rows — vault gating is lazy; boot OK. Set ANET_HUB_SECRET_VAULT_KEY when enabling provider/secret features.");
    }
  }).catch((e: any) => {
    console.warn(`[rfc-028 vault] boot banner skipped (${e?.message || e})`);
  });

  startedHub = { server, startedAt: new Date().toISOString() };
  return server;
}
/**
 * #2756 —— Hub 所在文件系统的水位。
 *
 * 只报「一块盘」：数据库目录所在的那块。多挂载点的主机（比如把 DB 放到单独卷）
 * 也能对得上，因为我们 statfs 的是 DB 的实际路径，不是写死 `/`。
 *
 * 为什么不在这里做告警：告警需要阈值与通知渠道，属于运维策略；这里只提供**可观测**。
 * 客户端/巡检脚本按 `used_pct > 90` 自己决定要不要叫。
 */
/**
 * `/health` 是**免鉴权**端点，而 host_disk.path 是数据库所在目录 ——
 * 在常见部署里就是 `$HOME/.commhub/`，等于把用户名公开出去。
 * 形状（挂载点）是运维需要的信息，**具体家目录名不是**。
 * 只在响应层做替换：hostDiskState() 仍返回真实路径（测试与 statfs 要用）。
 */
export function redactHomeInPath<T extends { path: string } | null>(d: T): T {
  if (!d) return d;
  const home = process.env.HOME || homedir();
  if (!home || home === "/") return d;
  return d.path === home || d.path.startsWith(home + "/")
    ? { ...d, path: "~" + d.path.slice(home.length) }
    : d;
}

export function hostDiskState(): { path: string; total_gb: number; used_gb: number; avail_gb: number; used_pct: number } | null {
  try {
    // 探针打在**数据库实际所在目录**上，而不是写死 `/`：多挂载点主机也能对得上。
    const dbFile = process.env.COMMHUB_DB || `${process.env.HOME || homedir()}/.commhub/commhub.db`;
    const probe = dbFile.includes("/") ? dbFile.replace(/[^/]*$/, "") || "/" : "/";
    const st = statfsSync(probe);
    const total = Number(st.blocks) * Number(st.bsize);
    const avail = Number(st.bavail) * Number(st.bsize);
    if (!Number.isFinite(total) || total <= 0) return null;
    const used = total - avail;
    const gb = (n: number) => Math.round((n / 1024 ** 3) * 10) / 10;
    return { path: probe, total_gb: gb(total), used_gb: gb(used), avail_gb: gb(avail), used_pct: Math.round((used / total) * 1000) / 10 };
  } catch {
    return null;
  }
}
