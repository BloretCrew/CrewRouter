import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const contract = JSON.parse(fs.readFileSync(path.join(root, 'sdk/contract/operations.json'), 'utf8'));
const openapi = JSON.parse(fs.readFileSync(path.join(root, 'sdk/contract/openapi.json'), 'utf8'));
const generatedCatalogs = [
  ['TypeScript', fs.readFileSync(path.join(root, 'sdk/typescript/src/generated/operations.ts'), 'utf8')],
  ['Python', fs.readFileSync(path.join(root, 'sdk/python/src/crewrouter/generated/operations.py'), 'utf8')],
  ['Go', fs.readFileSync(path.join(root, 'sdk/go/operations_gen.go'), 'utf8')],
];
const operations = contract.operations;
const ids = new Set();
let typedResponses = 0;

for (const operation of operations) {
  assert.ok(!ids.has(operation.operationId), `Duplicate operation id: ${operation.operationId}`);
  ids.add(operation.operationId);
  assert.ok(['generated', 'manual', 'excluded'].includes(operation.sdkStatus), `${operation.operationId} has no SDK status`);
  assert.ok(['typed', 'untyped'].includes(operation.response.schemaStatus), `${operation.operationId} has no response schema status`);
  assert.equal(operation.response.schemaStatus === 'typed', Boolean(operation.response.schema), `${operation.operationId} schema status/body mismatch`);
  if (operation.response.schemaStatus === 'typed') typedResponses += 1;
  if (operation.response.schemaRef) assert.equal(operation.response.schema.$ref, operation.response.schemaRef, `${operation.operationId} schema reference mismatch`);
  const refs = JSON.stringify(operation.response.schema).match(/#\/components\/schemas\/[A-Za-z0-9_]+/g) || [];
  for (const ref of refs) {
    const name = ref.split('/').pop();
    assert.ok(openapi.components.schemas[name], `${operation.operationId} references missing response schema ${name}`);
  }
  if (operation.sdkStatus === 'excluded') {
    assert.ok(['session_only', 'oauth_only', 'alias'].includes(operation.exclusion), `${operation.operationId} is excluded without a supported reason`);
  }
  if (operation.exclusion === 'permission_not_configured') {
    assert.fail(`${operation.operationId} is a functional route without a permission mapping`);
  }
  const expectedSchemas = {
    'admin.databaseStats.list': ['admin.database.read', '#/components/schemas/DatabaseStatsResponse'],
    'admin.teams.list': ['admin.teams.read', null],
    'agent.manage.threads.list': ['agent.manage', null],
    'agent.manage.threads.byId.get': ['agent.manage', '#/components/schemas/AgentManageThreadDetail'],
    'user.providers.byId.refreshModels': ['providers.write', '#/components/schemas/UserProviderModelsRefreshResponse'],
    'user.apiKeys.byId.update': ['keys.write', '#/components/schemas/ApiKeyUpdated'],
    'user.taskTree.list': ['usage.read', '#/components/schemas/TaskTreeResponse'],
    'admin.teams.create': ['admin.teams.write', '#/components/schemas/AdminTeam'],
    'admin.teams.byId.update': ['admin.teams.write', '#/components/schemas/AdminTeam'],
    'admin.teams.byId.setFrontier.update': ['admin.teams.write', '#/components/schemas/AdminTeam'],
    'admin.teams.byId.members.create': ['admin.teams.write', '#/components/schemas/AdminTeamMembersAdded'],
    'admin.teams.byId.members.byUserId.delete': ['admin.teams.write', '#/components/schemas/ApiKeyActionSuccess'],
    'admin.teams.byId.models.create': ['admin.teams.write', '#/components/schemas/AdminTeamModelsAdded'],
    'admin.teams.byId.models.byModelId.update': ['admin.teams.write', '#/components/schemas/AdminTeamModelUpdated'],
    'admin.teams.byId.models.batch': ['admin.teams.write', '#/components/schemas/AdminTeamModelsBatchUpdated'],
    'admin.teams.byId.models.byModelId.delete': ['admin.teams.write', '#/components/schemas/AdminTeamModelRemoved'],
    'admin.messageStats.list': ['admin.stats.read', '#/components/schemas/AdminMessageStatsResponse'],
    'user.messageStats.list': ['usage.read', '#/components/schemas/AdminMessageStatsResponse'],
    'admin.stats.latency.list': ['admin.stats.read', '#/components/schemas/LatencyStatsResponse'],
    'user.stats.latency.list': ['usage.read', '#/components/schemas/LatencyStatsResponse'],
    'admin.stats.providerQuota.history.list': ['admin.stats.read', '#/components/schemas/ProviderQuotaHistoryResponse'],
    'user.stats.providerQuota.history.list': ['usage.read', '#/components/schemas/ProviderQuotaHistoryResponse'],
    'admin.stats.providerQuota.list': ['admin.stats.read', '#/components/schemas/ProviderQuotaOverviewResponse'],
    'user.stats.providerQuota.list': ['usage.read', '#/components/schemas/ProviderQuotaOverviewResponse'],
    'admin.stats.multiDimension.list': ['admin.stats.read', null],
    'user.stats.multiDimension.list': ['usage.read', null],
    'admin.policyApprovals.list': ['admin.policies.read', '#/components/schemas/PolicyApprovalListResponse'],
    'admin.policyApprovals.byId.decide.create': ['admin.policies.write', '#/components/schemas/PolicyApprovalDecisionResponse'],
    'admin.policyChannels.byId.test': ['admin.policies.write', '#/components/schemas/PolicyChannelTestResponse'],
    'admin.policyMembers.byUserId.suspend.create': ['admin.policies.write', '#/components/schemas/PolicyMemberSuspendResponse'],
    'admin.policyMembers.byUserId.resume.create': ['admin.policies.write', '#/components/schemas/ApiKeyActionSuccess'],
    'admin.policyMembers.byUserId.bypass.create': ['admin.policies.write', '#/components/schemas/ApiKeyActionSuccess'],
    'admin.policyMembers.byUserId.role.create': ['admin.policies.write', '#/components/schemas/ApiKeyActionSuccess'],
    'admin.policyMembers.byUserId.offboard.create': ['admin.policies.write', null],
    'admin.policyMembers.bulk.create': ['admin.policies.write', '#/components/schemas/PolicyMemberBulkResponse'],
    'admin.policyTags.list': ['admin.policies.read', null],
    'admin.popupNotices.list': ['admin.popups.read', '#/components/schemas/AdminPopupNoticeListResponse'],
    'admin.popupNotices.create': ['admin.popups.write', '#/components/schemas/AdminPopupNoticeMutationResponse'],
    'admin.popupNotices.byId.update': ['admin.popups.write', '#/components/schemas/AdminPopupNoticeMutationResponse'],
    'admin.popupNotices.byId.enabled.update': ['admin.popups.write', '#/components/schemas/AdminPopupNoticeMutationResponse'],
    'admin.popupNotices.byId.reset': ['admin.popups.write', '#/components/schemas/AdminPopupNoticeResetResponse'],
    'admin.popupNotices.byId.delete': ['admin.popups.write', '#/components/schemas/ApiKeyActionSuccess'],
    'user.injectPrompts.list': ['prompts.read', '#/components/schemas/UserInjectPromptsListResponse'],
    'user.injectPrompts.create': ['prompts.write', '#/components/schemas/UserInjectPromptResponse'],
    'user.injectPrompts.byId.update': ['prompts.write', '#/components/schemas/UserInjectPromptResponse'],
    'user.injectPrompts.byId.toggle': ['prompts.write', '#/components/schemas/UserInjectPromptResponse'],
    'user.injectPrompts.byId.delete': ['prompts.write', '#/components/schemas/UserInjectPromptDeleteResponse'],
    'user.injectPrompts.byId.keys.update': ['prompts.write', '#/components/schemas/UserInjectPromptBindingsResponse'],
    'user.injectPrompts.myKeys.list': ['prompts.read', '#/components/schemas/UserInjectPromptKeysResponse'],
    'authInvites.list': ['admin.invites.read', null],
    'authInvites.create': ['admin.invites.write', '#/components/schemas/AuthInviteCreated'],
    'authInvites.byId.revoke': ['admin.invites.write', '#/components/schemas/ApiKeyActionSuccess'],
    'admin.redemptionCodes.list': ['admin.billing.read', null],
    'admin.redemptionCodes.create': ['admin.billing.write', '#/components/schemas/AdminRedemptionCode'],
    'admin.redemptionCodes.batch': ['admin.billing.write', '#/components/schemas/AdminRedemptionCodesBatchCreated'],
    'admin.redemptionCodes.generate.create': ['admin.billing.write', '#/components/schemas/AdminRedemptionCodesGenerated'],
    'admin.redemptionCodes.byId.delete': ['admin.billing.write', '#/components/schemas/ApiKeyActionSuccess'],
    'admin.redemptionCodes.batchDelete': ['admin.billing.write', '#/components/schemas/ApiKeyActionSuccess'],
    'admin.redemptionCodes.batchSetRefundable': ['admin.billing.write', '#/components/schemas/AdminRedemptionCodeRefundableBatch'],
    'admin.update.check': [null, '#/components/schemas/UpdateCheckResponse'],
    'admin.update.status.list': [null, '#/components/schemas/UpdateStatus'],
    'admin.update.runtime.list': [null, '#/components/schemas/UpdateRuntimeResponse'],
    'admin.update.apply': [null, '#/components/schemas/UpdateApplyResponse'],
    'user.alertSettings.list': ['notifications.read', '#/components/schemas/UserAlertSettings'],
    'user.alertSettings.update': ['notifications.write', '#/components/schemas/UserAlertSettingsUpdateResponse'],
    'user.alertSettings.test': ['notifications.write', '#/components/schemas/UserAlertTestResponse'],
    'user.alertHistory.list': ['notifications.read', null],
    'user.hookNotifyRules.list': ['notifications.read', '#/components/schemas/HookNotifyRulesResponse'],
    'user.hookNotifyRules.pushEnabled.update': ['notifications.write', '#/components/schemas/HookNotifyPushUpdateResponse'],
    'user.hookNotifyRules.selection.update': ['notifications.write', '#/components/schemas/HookNotifySelectionUpdateResponse'],
    'user.customInstructions.list': ['prompts.read', '#/components/schemas/UserCustomInstructionsResponse'],
    'user.customInstructions.byFingerprint.get': ['prompts.read', '#/components/schemas/UserCustomInstructionDetail'],
    'admin.settings.update': ['admin.settings.write', '#/components/schemas/ApiKeyActionSuccess'],
    'user.pluginPrefOptin.list': ['notifications.read', '#/components/schemas/UserPluginPrefOptin'],
    'user.pluginPrefOptin.update': ['notifications.write', '#/components/schemas/UserPluginPrefOptinUpdate'],
    'agent.images.list': ['agent.use', null],
    'agent.images.create': ['agent.use', '#/components/schemas/AgentImageGenerated'],
    'agent.manage.attachments.create': ['agent.manage', '#/components/schemas/AgentAttachmentUploadResponse'],
    'agent.manage.attachments.url.create': ['agent.manage', '#/components/schemas/AgentAttachmentUrlResponse'],
    'agent.manage.attachments.byId.delete': ['agent.manage', '#/components/schemas/ApiKeyActionSuccess'],
    'agent.manage.attachments.byId.get': ['agent.manage', '#/components/schemas/AgentAttachment'],
    'admin.stats.list': ['admin.stats.read', '#/components/schemas/AdminStatsResponse'],
    'user.stats.list': ['usage.read', '#/components/schemas/UserStatsResponse'],
    'wellKnown.oauthAuthorizationServer.list': [null, '#/components/schemas/OAuthAuthorizationServerMetadata'],
    'oauth.device.code.create': [null, '#/components/schemas/OAuthDeviceCodeResponse'],
    'oauth.token.create': [null, null],
    'user.balance.list': ['account.profile.read', '#/components/schemas/UserBalance'],
    'user.models.list': ['models.read', null],
    'user.myTeamModels.list': ['models.read', null],
    'user.models.create': ['models.write', '#/components/schemas/UserModelCreated'],
    'user.models.byId.update': ['models.write', '#/components/schemas/UserModelMutationResult'],
    'user.models.byId.delete': ['models.write', '#/components/schemas/UserModelMutationResult'],
    'user.models.byId.publish': ['models.write', '#/components/schemas/UserModelMutationResult'],
    'user.myTeamModels.batchDelete': ['models.write', '#/components/schemas/UserModelBatchDeleteResult'],
    'user.myTeamModels.batchUpdate': ['models.write', '#/components/schemas/UserModelBatchUpdateResult'],
    'user.apiKeys.byId.schedule.list': ['keys.read', '#/components/schemas/ApiKeySchedule'],
    'user.apiKeys.byId.schedule.update': ['keys.write', '#/components/schemas/ApiKeyActionSuccess'],
    'user.apiKeys.byId.signature.list': ['keys.read', null],
    'user.apiKeys.byId.signature.update': ['keys.write', null],
    'user.currentModel.list': ['account.profile.read', '#/components/schemas/CurrentModelResponse'],
    'user.currentModel.update': ['account.profile.write', '#/components/schemas/CurrentModelUpdateResponse'],
    'user.keyTags.byId.delete': ['keys.write', '#/components/schemas/ApiKeyActionSuccess'],
    'user.keyTags.reorder': ['keys.write', '#/components/schemas/ApiKeyActionSuccess'],
    'user.modelLibrary.hidden.update': ['models.write', '#/components/schemas/ModelLibraryHiddenResult'],
    'user.modelLibrary.hidden.delete': ['models.write', '#/components/schemas/ApiKeyActionSuccess'],
    'user.modelLibrary.star': ['models.write', '#/components/schemas/ModelLibraryStarResult'],
    'user.modelLibrary.order': ['models.write', '#/components/schemas/ApiKeyActionSuccess'],
    'user.modelLibrary.order2': ['models.write', '#/components/schemas/ApiKeyActionSuccess'],
    'user.modelLibrary.order.byTest.update': ['models.write', '#/components/schemas/ModelLibraryOrderByTestResult'],
    'admin.retentionConfig.list': ['admin.settings.read', '#/components/schemas/AdminRetentionConfig'],
    'admin.retentionConfig.update': ['admin.settings.write', '#/components/schemas/AdminRetentionConfigUpdateResponse'],
    'admin.retention.runCompress': ['admin.settings.write', '#/components/schemas/RetentionTaskQueued'],
    'admin.retention.runPurge': ['admin.settings.write', '#/components/schemas/RetentionTaskQueued'],
    'admin.retention.tasks.byTaskId.get': ['admin.settings.read', '#/components/schemas/RetentionTaskStatus'],
    'admin.requestQuotaConfig.update': ['admin.settings.write', '#/components/schemas/RequestQuotaConfigResponse'],
    'admin.agentWeb.list': ['admin.settings.read', '#/components/schemas/AgentWebConfigResponse'],
    'admin.agentWeb.update': ['admin.settings.write', '#/components/schemas/AgentWebConfigResponse'],
    'admin.requestQuotaConfig.list': ['admin.settings.read', '#/components/schemas/RequestQuotaConfig'],
    'admin.providers.lookupIndex.list': ['admin.providers.read', '#/components/schemas/ProviderLookupIndexResponse'],
    'admin.providers.quickAdd.create': ['admin.providers.write', '#/components/schemas/QuickAddProviderResponse'],
    'user.apiKeys.byId.members.create': ['keys.members', '#/components/schemas/ApiKeyMemberCreated'],
    'user.apiKeys.byId.members.byUserId.delete': ['keys.members', '#/components/schemas/ApiKeyActionSuccess'],
    'user.apiKeys.byId.members.me.delete': ['keys.members', '#/components/schemas/ApiKeyMemberLeft'],
    'user.apiKeys.byId.delete': ['keys.write', '#/components/schemas/ApiKeyActionSuccess'],
    'user.apiKeys.reorder': ['keys.write', '#/components/schemas/ApiKeyActionSuccess'],
    'user.apiKeys.byId.harnessModels.update': ['keys.write', '#/components/schemas/ApiKeyModelsUpdateResponse'],
    'user.apiKeys.create': ['keys.write', '#/components/schemas/ApiKeyCreated'],
    'user.usage.list': ['usage.read', null],
    'user.usage.create': ['usage.read', '#/components/schemas/CcSwitchUsageResponse'],
    'admin.seriesIcons.byName.delete': ['admin.models.write', '#/components/schemas/ApiKeyActionSuccess'],
    'admin.oauthClients.list': ['admin.oauth_clients.read', '#/components/schemas/AdminOAuthClientListResponse'],
    'admin.oauthClients.create': ['admin.oauth_clients.write', '#/components/schemas/AdminOAuthClientCreateResponse'],
    'admin.oauthClients.byClientId.update': ['admin.oauth_clients.write', '#/components/schemas/AdminOAuthClientUpdateResponse'],
    'admin.oauthClients.byClientId.rotateSecret': ['admin.oauth_clients.write', '#/components/schemas/AdminOAuthClientRotateResponse'],
    'admin.oauthClients.byClientId.delete': ['admin.oauth_clients.write', '#/components/schemas/AdminOAuthClientDeleteResponse'],
    'user.providers.create': ['providers.write', '#/components/schemas/UserProviderCreated'],
    'user.providers.quota.list': ['providers.read', '#/components/schemas/UserProviderQuotaResponse'],
    'user.providers.quota.refresh': ['providers.write', '#/components/schemas/UserProviderQuotaResponse'],
    '2fa.generate.list': [null, '#/components/schemas/TwoFactorGenerateResponse'],
    '2fa.enable': [null, '#/components/schemas/ApiKeyActionSuccess'],
    '2fa.disable': [null, '#/components/schemas/ApiKeyActionSuccess'],
    '2fa.verify': [null, '#/components/schemas/TwoFactorVerifyResponse'],
    '2fa.status.list': [null, '#/components/schemas/TwoFactorStatusResponse'],
    'user.notificationSettings.list': ['notifications.read', '#/components/schemas/NotificationSettingsResponse'],
    'user.notificationSettings.update': ['notifications.write', '#/components/schemas/ApiKeyActionSuccess'],
    'user.notificationSettings.test': ['notifications.write', '#/components/schemas/ApiKeyActionSuccess'],
    'user.notifications.list': ['notifications.read', null],
    'user.notifications.byId.read': ['notifications.write', null],
    'user.notifications.byId.delete': ['notifications.write', null],
    'user.notifications.delete': ['notifications.write', '#/components/schemas/ApiKeyActionSuccess'],
    'user.popupNotices.list': ['notifications.read', null],
    'user.popupNotices.seen': ['notifications.write', null],
    'user.signature.list': ['account.profile.read', '#/components/schemas/UserSignatureResponse'],
    'user.signature.update': ['account.profile.write', '#/components/schemas/UserSignatureUpdateResponse'],
    'user.settings.update': ['account.profile.write', '#/components/schemas/ApiKeyActionSuccess'],
    'user.suspension.list': ['account.policies.read', '#/components/schemas/UserSuspensionResponse'],
    'admin.policies.list': ['admin.policies.read', '#/components/schemas/PolicyListResponse'],
    'admin.policies.byId.get': ['admin.policies.read', '#/components/schemas/PolicyDetailResponse'],
    'admin.policies.create': ['admin.policies.write', '#/components/schemas/PolicyRecord'],
    'admin.policies.byId.update': ['admin.policies.write', '#/components/schemas/PolicyRecord'],
    'admin.policies.byId.publish': ['admin.policies.write', '#/components/schemas/PolicyRecord'],
    'admin.policies.byId.unpublish.create': ['admin.policies.write', '#/components/schemas/PolicyRecord'],
    'admin.policies.byId.archive.create': ['admin.policies.write', '#/components/schemas/PolicyRecord'],
    'admin.policies.byId.duplicate.create': ['admin.policies.write', '#/components/schemas/PolicyRecord'],
    'admin.policies.byId.rollback.byVersion.create': ['admin.policies.write', '#/components/schemas/PolicyRecord'],
    'admin.policies.fromTemplate.create': ['admin.policies.write', '#/components/schemas/PolicyRecord'],
    'admin.policies.byId.versions.list': ['admin.policies.read', null],
    'admin.policies.byId.delete': ['admin.policies.write', '#/components/schemas/ApiKeyActionSuccess'],
    'admin.policies.bulk.create': ['admin.policies.write', null],
    'admin.policyChannels.list': ['admin.policies.read', null],
    'admin.policyChannels.create': ['admin.policies.write', '#/components/schemas/PolicyChannel'],
    'admin.policyChannels.byId.update': ['admin.policies.write', '#/components/schemas/PolicyChannel'],
    'admin.policyChannels.byId.delete': ['admin.policies.write', '#/components/schemas/ApiKeyActionSuccess'],
    'admin.policyAlertRules.list': ['admin.policies.read', null],
    'admin.policyAlertRules.create': ['admin.policies.write', '#/components/schemas/PolicyAlertRule'],
    'admin.policyAlertRules.byId.update': ['admin.policies.write', '#/components/schemas/PolicyAlertRule'],
    'admin.policyAlertRules.byId.delete': ['admin.policies.write', '#/components/schemas/ApiKeyActionSuccess'],
    'admin.policySettings.list': ['admin.policies.read', '#/components/schemas/PolicySettingsResponse'],
    'admin.policySettings.update': ['admin.policies.write', null],
    'admin.policySettings.killSwitch.create': ['admin.policies.write', null],
    'admin.policyClients.list': ['admin.policies.read', null],
    'admin.policyGroups.list': ['admin.policies.read', null],
    'admin.policyGroups.create': ['admin.policies.write', '#/components/schemas/PolicyGroup'],
    'admin.policyGroups.byId.update': ['admin.policies.write', '#/components/schemas/PolicyGroup'],
    'admin.policyGroups.byId.delete': ['admin.policies.write', '#/components/schemas/ApiKeyActionSuccess'],
    'admin.policyTeams.list': ['admin.policies.read', null],
    'admin.policyUsers.list': ['admin.policies.read', null],
    'admin.policyMembers.list': ['admin.policies.read', null],
    'admin.policyExemptions.list': ['admin.policies.read', null],
    'admin.policyExemptions.create': ['admin.policies.write', '#/components/schemas/PolicyExemption'],
    'admin.policyExemptions.fromHit.byHitId.create': ['admin.policies.write', '#/components/schemas/PolicyExemption'],
    'admin.policyExemptions.byId.delete': ['admin.policies.write', '#/components/schemas/ApiKeyActionSuccess'],
    'admin.policyAppeals.list': ['admin.policies.read', null],
    'admin.policyAppeals.byId.decide.create': ['admin.policies.write', '#/components/schemas/PolicyAppeal'],
    'admin.policyHits.list': ['admin.policies.read', null],
    'admin.policyHits.byId.get': ['admin.policies.read', '#/components/schemas/PolicyHit'],
    'admin.policyLoginEvents.list': ['admin.policies.read', null],
    'admin.models.create': ['admin.models.write', '#/components/schemas/ApiKeyActionSuccess'],
    'admin.models.byId.delete': ['admin.models.write', null],
    'admin.models.batchDelete': ['admin.models.write', null],
    'admin.models.batchUpdate': ['admin.models.write', null],
    'admin.models.batchAdd': ['admin.models.write', null],
    'admin.models.batchUpdatePrices': ['admin.models.write', '#/components/schemas/AdminModelBatchCountResponse'],
    'admin.models.batchSetPrices': ['admin.models.write', '#/components/schemas/AdminModelPriceBatchResponse'],
    'admin.models.batchSetReferencePrices': ['admin.models.write', '#/components/schemas/AdminModelPriceBatchResponse'],
    'admin.models.batchUpdateRatelimit': ['admin.models.write', '#/components/schemas/AdminModelBatchCountResponse'],
    'admin.models.batchUpdateDescription': ['admin.models.write', '#/components/schemas/AdminModelBatchCountResponse'],
    'admin.models.batchUpdateSeries': ['admin.models.write', '#/components/schemas/AdminModelBatchCountResponse'],
    'admin.models.batchSyncCachedPrice': ['admin.models.write', '#/components/schemas/AdminModelBatchCountResponse'],
    'admin.models.batchAdjustByReferencePreview': ['admin.models.write', null],
    'admin.models.batchAdjustByReference': ['admin.models.write', '#/components/schemas/AdminModelBatchCountResponse'],
    'admin.modelLibrary.list': ['admin.models.read', null],
    'auth.status.list': [null, '#/components/schemas/AuthStatusResponse'],
    'auth.me.list': [null, '#/components/schemas/AuthSessionUser'],
    'auth.setPassword.create': [null, '#/components/schemas/AuthPasswordMutationResponse'],
    'auth.changePassword.create': [null, '#/components/schemas/AuthPasswordMutationResponse'],
    'auth.feishu.status.list': [null, '#/components/schemas/FeishuStatusResponse'],
    'auth.feishu.pending.list': [null, '#/components/schemas/FeishuPendingResponse'],
    'auth.passport.redirectUri.list': [null, '#/components/schemas/PassportRedirectUriResponse'],
    'admin.fusionConfigs.list': ['admin.models.read', null],
    'admin.fusionConfigs.create': ['admin.models.write', '#/components/schemas/FusionConfig'],
    'admin.fusionConfigs.byId.get': ['admin.models.read', '#/components/schemas/FusionConfig'],
    'admin.fusionConfigs.byId.update': ['admin.models.write', '#/components/schemas/FusionConfig'],
    'admin.fusionConfigs.byId.delete': ['admin.models.write', null],
    'admin.fusionConfigs.batchDelete': ['admin.models.write', null],
    'admin.fusionUsage.list': ['admin.stats.read', null],
    'admin.fusionUsage.stats.list': ['admin.stats.read', '#/components/schemas/FusionUsageStats'],
    'user.modelLibrary.list': ['models.read', null],
    'user.modelLibrary.search': ['models.read', null],
    'admin.providers.create': ['admin.providers.write', null],
    'admin.providers.byId.delete': ['admin.providers.write', null],
    'admin.providers.byId.toggleQuota': ['admin.providers.write', null],
    'admin.providers.byId.toggleEnabled': ['admin.providers.write', null],
    'admin.providers.byId.ping': ['admin.providers.read', '#/components/schemas/ProviderPingResponse'],
    'admin.providers.byId.syncModels': ['admin.providers.write', '#/components/schemas/ProviderModelSyncResponse'],
    'admin.providers.byId.defaultQuotaScript.list': ['admin.providers.read', null],
    'admin.providers.byId.quotaScript.create': ['admin.providers.write', '#/components/schemas/ApiKeyActionSuccess'],
    'admin.providers.byId.proxyPool.add': ['admin.providers.write', null],
    'admin.providers.byId.proxyPool.create': ['admin.providers.write', '#/components/schemas/ApiKeyActionSuccess'],
    'admin.providers.byId.proxyPool.byProxyId.delete': ['admin.providers.write', '#/components/schemas/ApiKeyActionSuccess'],
    'admin.providers.byId.proxyPool.byProxyId.toggle': ['admin.providers.write', null],
    'admin.providers.byId.cleanupStaleModels': ['admin.providers.write', '#/components/schemas/ProviderCleanupStaleResponse'],
    'admin.providers.byId.fetchModels': ['admin.providers.read', '#/components/schemas/ProviderFetchModelsResponse'],
    'admin.providers.cleanupStaleModels': ['admin.providers.write', '#/components/schemas/ProviderCleanupAllResponse'],
    'admin.providers.byId.checkQuota': ['admin.providers.read', '#/components/schemas/ProviderQuotaCheckResponse'],
    'admin.providers.byId.refreshKey': ['admin.providers.write', null],
    'admin.providers.byId.tags.update': ['admin.providers.write', null],
    'admin.providers.cpa.accounts.create': ['admin.providers.write', null],
    'admin.providers.list': ['admin.providers.read', null],
    'admin.providers.byId.get': ['admin.providers.read', '#/components/schemas/ProviderAdminDetail'],
    'admin.providers.refreshStatus': ['admin.providers.read', null],
    'admin.policies.overview.list': ['admin.policies.read', null],
    'admin.policies.templates.list': ['admin.policies.read', null],
    'admin.policies.effective.list': ['admin.policies.read', null],
    'admin.policies.health.list': ['admin.policies.read', null],
    'admin.policies.conflicts.list': ['admin.policies.read', null],
    'admin.policies.export': ['admin.policies.read', null],
    'admin.policies.preview.create': ['admin.policies.write', null],
    'admin.policies.byId.diff.list': ['admin.policies.read', null],
    'admin.policies.schema.list': ['admin.policies.read', null],
    'admin.policies.simulate.create': ['admin.policies.write', null],
    'admin.policies.outputScan.create': ['admin.policies.write', null],
    'admin.policies.report.list': ['admin.policies.read', null],
    'admin.policies.analytics.list': ['admin.policies.read', '#/components/schemas/PolicyAnalytics'],
    'admin.policies.import': ['admin.policies.write', null],
    'admin.auditLogs.list': ['admin.audit.read', null],
    'admin.errorLogs.list': ['admin.audit.read', null],
    'admin.products.batchDelete': ['admin.billing.write', '#/components/schemas/ApiKeyActionSuccess'],
    'admin.models.byId.test': ['admin.models.write', '#/components/schemas/AdminModelTestResponse'],
    'admin.models.testBatch': ['admin.models.write', '#/components/schemas/AdminModelTestBatchResponse'],
    'user.models.byId.test': ['models.write', '#/components/schemas/AdminModelTestResponse'],
    'user.models.testBatch': ['models.write', '#/components/schemas/AdminModelTestBatchResponse'],
    'user.sessions.search': ['usage.read', '#/components/schemas/UserSessionSearchResponse'],
    'user.sessions.list': ['usage.read', '#/components/schemas/UserSessionListResponse'],
    'user.sessions.bySessionKey.summary': ['usage.read', '#/components/schemas/UserSessionSummaryResponse'],
    'user.sessions.bySessionKey.summary2': ['usage.write', '#/components/schemas/UserSessionSummaryResponse'],
    'user.redeem': ['account.redeem', '#/components/schemas/UserRedeemResponse'],
    'admin.users.byId.refund.create': ['admin.users.write', '#/components/schemas/AdminUserRefundResponse'],
    'admin.users.byId.update': ['admin.users.write', '#/components/schemas/ApiKeyActionSuccess'],
    'admin.teams.byId.delete': ['admin.teams.write', '#/components/schemas/ApiKeyActionSuccess'],
    'admin.stats.multi.list': ['admin.stats.read', '#/components/schemas/AdminMultiStatsResponse'],
    'playground.history.list': ['playground.use', '#/components/schemas/PlaygroundHistoryResponse'],
    'playground.history.byId.get': ['playground.use', '#/components/schemas/PlaygroundHistoryRecord'],
    'playground.history.byId.delete': ['playground.use', '#/components/schemas/ApiKeyActionSuccess'],
    'user.policyRole.list': ['account.policies.read', '#/components/schemas/UserPolicyRoleResponse'],
    'user.policies.blocks.list': ['account.policies.read', null],
    'user.policyAppeals.list': ['account.policies.read', null],
    'user.policyAppeals.create': ['account.policies.appeal', '#/components/schemas/UserPolicyAppeal'],
    'user.policyApprovals.byId.get': ['account.policies.read', '#/components/schemas/UserPolicyApproval'],
    'user.policies.mine.list': ['account.policies.read', '#/components/schemas/UserPolicyMineResponse'],
    'user.contextPressure.list': ['usage.read', '#/components/schemas/UserContextPressureResponse'],
    'user.leaderboard.list': ['usage.read', '#/components/schemas/UserLeaderboardResponse'],
    'user.projectStats.list': ['usage.read', '#/components/schemas/UserProjectStatsResponse'],
    'admin.customInstructions.list': ['admin.audit.read', '#/components/schemas/AdminCustomInstructionsResponse'],
    'admin.customInstructions.byFingerprint.get': ['admin.audit.read', '#/components/schemas/AdminCustomInstructionDetail'],
    'user.auditLogs.list': ['usage.read', '#/components/schemas/UserAuditLogsResponse'],
    'user.avatar.create': ['account.profile.write', '#/components/schemas/UserAvatarUploadResponse'],
    'user.myProviders.list': ['providers.read', null],
    'setup.status.list': [null, '#/components/schemas/SetupStatusResponse'],
    'setup.edition.create': [null, '#/components/schemas/SetupEditionResponse'],
    'setup.mode.create': [null, null],
    'setup.admin.create': [null, '#/components/schemas/SetupAdminResponse'],
    'user.traceSessions.list': ['usage.read', null],
    'user.traceSessions.byPublicId.get': ['usage.read', '#/components/schemas/UserTraceSessionDetailResponse'],
    'user.sessions.bySessionKey.messages.list': ['usage.read', '#/components/schemas/UserSessionDetailResponse'],
    'admin.usageLogs.byId.get': ['admin.audit.read', null],
    'user.modelTrace.bank.list': [null, '#/components/schemas/ModelTraceBankResponse'],
    'user.modelTrace.targets.list': [null, '#/components/schemas/ModelTraceTargetListResponse'],
    'user.modelTrace.jobs.list': [null, '#/components/schemas/ModelTraceJobListResponse'],
    'user.modelTrace.jobs.create': [null, '#/components/schemas/ModelTraceJobResponse'],
    'user.modelTrace.jobs.byId.get': [null, '#/components/schemas/ModelTraceJobResponse'],
    'user.modelTrace.jobs.byId.cancel': [null, '#/components/schemas/ModelTraceJobResponse'],
    'admin.feishuLogin.list': ['admin.settings.read', '#/components/schemas/FeishuAdminConfig'],
    'admin.feishuLogin.update': ['admin.settings.write', null],
    'user.providers.byId.update': ['providers.write', '#/components/schemas/ApiKeyActionSuccess'],
    'user.providers.byId.delete': ['providers.write', '#/components/schemas/ApiKeyActionSuccess'],
    'user.providers.byId.ping': ['providers.read', '#/components/schemas/UserProviderPingResponse'],
    'user.providers.lookupIndex.list': ['providers.read', null],
    'user.providers.lookup.byName.get': ['providers.read', '#/components/schemas/UserProviderCatalogItem'],
    'user.providers.byId.models.list': ['models.read', null],
    'user.team.byTeamId.provider.byProviderId.models.list': ['models.read', '#/components/schemas/UserTeamProviderModelsResponse'],
    'user.providers.byProviderId.models.byModelId.delete': ['models.write', '#/components/schemas/ApiKeyActionSuccess'],
    'user.providers.byProviderId.models.batchDelete': ['models.write', '#/components/schemas/UserProviderModelBatchDeleteResponse'],
    'user.providers.byProviderId.models.batchUpdate': ['models.write', '#/components/schemas/UserProviderModelBatchUpdateResponse'],
  };
  if (expectedSchemas[operation.operationId]) {
    assert.equal(operation.permission, expectedSchemas[operation.operationId][0]);
    assert.equal(operation.response.schemaStatus, 'typed', `${operation.operationId} expected typed response`);
    if (expectedSchemas[operation.operationId][1]) assert.equal(operation.response.schemaRef, expectedSchemas[operation.operationId][1]);
    if (operation.operationId === 'admin.teams.list') assert.equal(operation.response.schema.items.$ref, '#/components/schemas/AdminTeam');
    if (operation.operationId === 'oauth.token.create') assert.ok(Array.isArray(operation.response.schema.oneOf));
    if (operation.operationId === 'user.traceSessions.list') assert.equal(operation.response.schema.items.$ref, '#/components/schemas/UserTraceSession');
    if (operation.operationId === 'user.policies.blocks.list') assert.equal(operation.response.schema.items.$ref, '#/components/schemas/UserPolicyBlock');
    if (operation.operationId === 'user.policyAppeals.list') assert.equal(operation.response.schema.items.$ref, '#/components/schemas/UserPolicyAppeal');
    if (operation.operationId === 'admin.usageLogs.byId.get') assert.equal(operation.response.schema.properties.log.allOf[0].$ref, '#/components/schemas/UserUsageLogDetail');
    if (operation.operationId === 'admin.stats.multi.list') {
      const schema = openapi.components.schemas.AdminMultiStatsResponse;
      assert.ok(schema.required.includes('combinations'));
      assert.ok(schema.properties.dimensions.required.includes('plugins'));
      assert.ok(openapi.components.schemas.AdminMultiStatsCombination.properties.quota_account_ids);
    }
    if (operation.operationId === 'agent.manage.threads.list') {
      assert.equal(operation.response.schema.items.$ref, '#/components/schemas/AgentManageThread');
    }
    if (operation.operationId === 'agent.manage.threads.byId.get') {
      const schema = openapi.components.schemas.AgentManageThreadDetail;
      assert.equal(schema.properties.messages.items.$ref, '#/components/schemas/AgentManageMessage');
      assert.equal(schema.properties.attachments.items.additionalProperties, true);
    }
    if (operation.operationId === 'clientEvents.live.list') {
      const schema = openapi.components.schemas.ClientEventLiveResponse;
      assert.equal(schema.properties.machines.additionalProperties.$ref, '#/components/schemas/ClientEventMachine');
      assert.equal(schema.properties.sessions.items.$ref, '#/components/schemas/ClientEventSession');
    }
    if (operation.operationId === 'i18n.catalog.list') assert.equal(operation.response.schema.additionalProperties.type, 'string');
  }
  if (operation.operationId === 'user.taskGroups.list') {
    assert.equal(operation.response.schema.oneOf.length, 2);
    assert.equal(operation.response.schema.oneOf[0].$ref, '#/components/schemas/TaskGroupsResponse');
    assert.equal(operation.response.schema.oneOf[1].$ref, '#/components/schemas/TaskGroupDetailResponse');
  }
  if (operation.operationId === 'user.usageLogs.export') {
    assert.equal(operation.response.kind, 'mixed');
    assert.equal(operation.response.mediaType, 'text/csv; charset=utf-8');
    const openApiPath = operation.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
    assert.ok(openapi.paths[openApiPath].get.responses['200'].content['text/csv; charset=utf-8']);
  }
  if (operation.operationId === 'user.traceSessions.byPublicId.export') {
    assert.deepEqual(operation.response.mediaTypes, ['application/json', 'text/csv; charset=utf-8']);
    const openApiPath = operation.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
    const content = openapi.paths[openApiPath].get.responses['200'].content;
    assert.ok(content['application/json']);
    assert.ok(content['text/csv; charset=utf-8']);
  }
  if (operation.operationId === 'admin.usageLogs.export') {
    assert.equal(operation.response.kind, 'mixed');
    assert.equal(operation.response.mediaType, 'text/csv; charset=utf-8');
    const openApiPath = operation.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
    assert.ok(openapi.paths[openApiPath].get.responses['200'].content['text/csv; charset=utf-8']);
  }
  if (operation.operationId === 'admin.exportUsage') {
    assert.equal(operation.response.schemaRef, '#/components/schemas/AdminUsageExportResponse');
    const schema = openapi.components.schemas.AdminUsageExportResponse;
    assert.equal(schema.properties.whitelist.$ref, undefined);
    assert.equal(schema.properties.rows.items.properties.request_count.type, 'integer');
  }
  if (operation.operationId === 'oauth.authorizations.list') {
    assert.equal(openapi.components.schemas.OAuthAuthorizationsResponse.properties.authorizations.items.$ref, '#/components/schemas/OAuthAuthorization');
  }
  if (operation.operationId === 'oauth.authorizations.revoke') assert.equal(openapi.components.schemas.OAuthActionResponse.oneOf.length, 2);
  if (operation.operationId === 'oauth.device.authorize.create') {
    assert.equal(operation.response.kind, 'text');
    assert.equal(operation.response.mediaType, 'text/plain; charset=utf-8');
  }
  if (operation.operationId === 'admin.policyHits.stream.list') {
    assert.equal(operation.response.kind, 'sse');
    assert.equal(operation.response.mediaType, 'text/event-stream; charset=utf-8');
    const openApiPath = operation.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
    assert.ok(openapi.paths[openApiPath].get.responses['200'].content['text/event-stream']);
  }
  if (['agent.manage.runs.create', 'agent.manage.approvals.byId.create'].includes(operation.operationId)) {
    assert.equal(operation.response.kind, 'sse');
    assert.equal(operation.sdkStatus, 'manual');
  }
  if (operation.operationId === 'playground.diagnose.list') {
    assert.equal(operation.response.schemaRef, '#/components/schemas/PlaygroundDiagnoseResponse');
    assert.equal(openapi.components.schemas.PlaygroundDiagnoseResponse.properties.recentRecords.items.properties.id.type, 'integer');
  }
  if (operation.operationId === 'playground.chat.create') {
    assert.equal(operation.response.kind, 'mixed');
    assert.equal(operation.streaming, true);
    assert.equal(operation.sdkStatus, 'manual');
    assert.deepEqual(operation.response.mediaTypes, ['application/json', 'text/event-stream']);
  }
  if (['interactions.create', 'v1beta.interactions.create'].includes(operation.operationId)) {
    assert.equal(operation.sdkStatus, 'manual');
    assert.equal(operation.response.kind, 'mixed');
    assert.deepEqual(operation.response.mediaTypes, ['application/json', 'text/event-stream']);
  }
  if (['models.create', 'v1beta.models.create'].includes(operation.operationId)) {
    assert.equal(operation.sdkStatus, 'manual');
    assert.equal(operation.response.kind, 'mixed');
    assert.deepEqual(operation.response.mediaTypes, ['application/json', 'text/event-stream']);
    assert.equal(operation.response.schema.additionalProperties, true);
  }
  if (['interactions.create', 'v1beta.interactions.create'].includes(operation.operationId)) {
    assert.equal(operation.response.schema.additionalProperties, true);
  }
  if (operation.operationId === 'gateway.models.list') {
    assert.equal(operation.response.schemaRef, '#/components/schemas/OpenAIModelsResponse');
    assert.equal(openapi.components.schemas.OpenAIModelsResponse.properties.data.items.$ref, '#/components/schemas/OpenAIModel');
  }
  if (operation.operationId === 'v1beta.models.list') {
    assert.equal(operation.response.schemaRef, '#/components/schemas/GeminiModelsResponse');
    assert.equal(openapi.components.schemas.GeminiModelsResponse.properties.models.items.$ref, '#/components/schemas/GeminiModel');
  }
  if (operation.operationId === 'v1beta.models.list2') assert.equal(operation.response.schema.oneOf.length, 2);
  if (['interactions.byId.get', 'v1beta.interactions.byId.get'].includes(operation.operationId)) {
    assert.equal(operation.response.schemaRef, '#/components/schemas/InteractionRecord');
    assert.equal(openapi.components.schemas.InteractionRecord.properties.steps.items.additionalProperties, true);
  }
  if (['interactions.byId.delete', 'interactions.byId.cancel', 'v1beta.interactions.byId.delete', 'v1beta.interactions.byId.cancel'].includes(operation.operationId)) {
    assert.equal(operation.response.schemaRef, '#/components/schemas/InteractionMutationResponse');
  }
  if (operation.operationId === 'oauth.desktopSession.create') assert.equal(operation.response.schemaRef, '#/components/schemas/OAuthDesktopSessionResponse');
  if (operation.operationId === 'oauth.githubActions.create') assert.equal(operation.response.schemaRef, '#/components/schemas/OAuthAccessTokenResponse');
  if (operation.operationId === 'oauth.revoke') assert.equal(openapi.components.schemas.OAuthRevokeResponse.oneOf.length, 2);
  if (['oauth.authorize.list', 'oauth.device.list'].includes(operation.operationId)) {
    assert.equal(operation.response.kind, 'html');
    const openApiPath = operation.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
    assert.ok(openapi.paths[openApiPath].get.responses['200'].content['text/html']);
  }
  if (['auth.feishu.list', 'auth.feishu.callback.list', 'auth.passport.list', 'auth.passport.callback.list', 'auth.passport.cancel', 'auth.logout.list', 'oauth.authorize.approve'].includes(operation.operationId)) {
    assert.equal(operation.response.kind, 'redirect');
    assert.equal(operation.response.redirectStatus, 302);
    const openApiPath = operation.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
    const method = operation.method.toLowerCase();
    assert.ok(openapi.paths[openApiPath][method].responses['302'].headers.Location);
  }
  if (operation.operationId === 'auth.login.create') {
    assert.equal(operation.response.kind, 'mixed');
    assert.deepEqual(operation.response.mediaTypes, ['application/json', 'text/html']);
    assert.equal(operation.response.schemaRef, '#/components/schemas/AuthLoginResponse');
    assert.equal(openapi.components.schemas.AuthLoginResponse.oneOf.length, 3);
  }
  if (operation.operationId === 'auth.login.2fa.create') assert.equal(operation.response.schemaRef, '#/components/schemas/SessionLoginUser');
  if (operation.operationId === 'auth.feishu.bind.create') assert.equal(operation.response.schema.properties.redirect.enum.length, 2);
  if (operation.operationId === 'admin.models.list') {
    assert.equal(operation.response.schemaRef, '#/components/schemas/AdminModelsResponse');
    assert.equal(openapi.components.schemas.AdminModelsResponse.oneOf.length, 2);
    assert.equal(openapi.components.schemas.AdminModelRow.additionalProperties, true);
  }
  if (operation.operationId === 'user.docsContent.list') assert.equal(operation.response.schema.additionalProperties, true);
  if (operation.operationId === 'playground.thinkingCapabilities.list') {
    assert.equal(operation.response.schemaRef, '#/components/schemas/ThinkingCapabilitiesResponse');
    assert.equal(openapi.components.schemas.ThinkingCapabilitiesResponse.additionalProperties.$ref, '#/components/schemas/ThinkingCapability');
  }
  if (['admin.importCodex', 'admin.importGrok', 'admin.importOpencode'].includes(operation.operationId)) {
    assert.equal(openapi.components.schemas.ProviderImportResponse.oneOf.length, 2);
  }
  if (operation.operationId.startsWith('admin.userGroups.') || operation.operationId.startsWith('admin.userGroupRules.')) {
    assert.equal(operation.response.schemaRef, '#/components/schemas/DeprecatedRouteError');
    const openApiPath = operation.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
    const route = openapi.paths[openApiPath][operation.method.toLowerCase()];
    assert.ok(route.deprecated);
    assert.ok(route.responses['410']);
    assert.ok(!route.responses['200']);
  }
  if (operation.operationId === 'oauth.device.code.create') {
    assert.equal(operation.sdkStatus, 'generated');
    assert.deepEqual(operation.authModes, []);
  }
  const typedResponseRefs = {
    'clientEvents.create': '#/components/schemas/ClientEventCreateResponse',
    'clientEvents.capabilities.list': '#/components/schemas/ClientEventCapabilitiesResponse',
    'clientEvents.live.list': '#/components/schemas/ClientEventLiveResponse',
    'clientEvents.recentEvents.list': '#/components/schemas/ClientEventRecentResponse',
    'i18n.catalog.list': '#/components/schemas/I18nCatalogResponse',
    'passkey.register.verify': '#/components/schemas/PasskeyRegistrationResponse',
    'passkey.login.verify': '#/components/schemas/PasskeyLoginResponse',
    'passkey.byCredentialID.delete': '#/components/schemas/ApiKeyActionSuccess',
  };
  if (typedResponseRefs[operation.operationId]) {
    assert.equal(operation.response.schemaStatus, 'typed');
    assert.equal(operation.response.schemaRef, typedResponseRefs[operation.operationId]);
  }
  if (operation.operationId === 'passkey.list.list') {
    assert.equal(operation.response.schema.items.$ref, '#/components/schemas/PasskeyListItem');
  }
  if (['passkey.register.options.list', 'passkey.login.options.create'].includes(operation.operationId)) {
    assert.equal(operation.response.schema.additionalProperties, true);
  }
  if (operation.operationId === 'admin.policies.metrics.list') {
    assert.equal(operation.response.kind, 'text');
    assert.equal(operation.response.mediaType, 'text/plain; version=0.0.4');
    assert.equal(operation.response.schemaStatus, 'untyped');
    assert.equal(operation.sdkStatus, 'generated');
    for (const [language, catalog] of generatedCatalogs) {
      assert.ok(catalog.includes(language === 'Go' ? 'ResponseKind' : 'responseKind'), `${language} catalog has no response kind metadata`);
      assert.ok(catalog.includes('text/plain; version=0.0.4'), `${language} catalog has no text response media type`);
    }
  }
  if (['agent.images.byId.content.list', 'agent.manage.attachments.byId.content.list'].includes(operation.operationId)) {
    assert.equal(operation.response.kind, 'binary');
    assert.equal(operation.response.mediaType, 'application/octet-stream');
    assert.equal(operation.response.schemaStatus, 'untyped');
    const openApiPath = operation.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
    const response = openapi.paths[openApiPath].get.responses['200'];
    assert.deepEqual(response.content['application/octet-stream'].schema, { type: 'string', format: 'binary' });
  }
  if (operation.operationId === 'oauth.device.list' || operation.operationId === 'oauth.device.authorize.create') {
    assert.equal(operation.sdkStatus, 'excluded');
    assert.equal(operation.exclusion, 'session_only');
  }
  if (operation.sdkStatus !== 'excluded' || operation.exclusion !== 'alias') {
    for (const [language, catalog] of generatedCatalogs) {
      assert.ok(catalog.includes(operation.operationId), `${operation.operationId} missing from ${language} operation catalog`);
      assert.ok(catalog.includes(operation.response.schemaStatus), `${operation.operationId} response schema status missing from ${language} catalog`);
    }
  }
}

const summary = operations.reduce((result, operation) => {
  const key = `${operation.sdkStatus}:${operation.exclusion || ''}`;
  result[key] = (result[key] || 0) + 1;
  return result;
}, {});
console.log(`Operation coverage: ${operations.length} routes, ${typedResponses} typed responses; ${JSON.stringify(summary)}`);
