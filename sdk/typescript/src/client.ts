import { CrewRouterError } from './errors.js';
import { OPERATIONS, type CrewRouterOperation, type OperationId } from './generated/operations.js';
import { HttpClient } from './http.js';
import type {
  AnthropicMessagesRequest,
  AdminUsersResponse,
  AdminUserCodeBalanceItem,
  AdminUsageLogsResponse,
  AdminStatsFiltersResponse,
  AdminProduct,
  AdminProductCreateRequest,
  AdminProductUpdateRequest,
  AdminSeriesIcon,
  AdminSeriesIconCreateResponse,
  AdminRetentionConfig,
  AdminRetentionConfigUpdate,
  AdminRetentionConfigUpdateResponse,
  AdminProviderTag,
  CacheStatusResponse,
  CacheResetResponse,
  AdminProviderTagUpdateResponse,
  TeamMember,
  TeamModelListItem,
  TeamQuotaRule,
  TeamQuotaRuleCreateRequest,
  TeamQuotaRuleCreated,
  TeamRuleDeleteResponse,
  ApiKeyActionSuccess,
  ApiKeyEnabledUpdateResponse,
  ApiKeySwallowImagesUpdateResponse,
  ApiKeyCommandsUpdateResponse,
  ApiKeyClaudeConfig,
  ApiKeyFusionConfig,
  ApiKeyFusionConfigPut,
  ApiKeyDailyUsageItem,
  ApiKeyListItem,
  ApiKeyTagsResponse,
  ApiKeyMembersResponse,
  ApiKeyModelsResponse,
  ApiKeyModelsUpdateResponse,
  ApiKeyHarnessModelsResponse,
  ApiKeyRequestModelBindingInput,
  ApiKeyRequestModelBindingSaved,
  ApiKeyRequestModelBindingsResponse,
  ApiKeyRequestModelBindingsPut,
  ApiKeyRequestModelBindingsUpdateResponse,
  ApiKeyQuotaWarning,
  ApiKeySchedule,
  CallOptions,
  ChatCompletionRequest,
  CrewRouterOptions,
  CrewRouterResponse,
  CurrentModelResponse,
  DailyUsageItem,
  UserBalance,
  UserKeyTag,
  UserModelListItem,
  UserModelInfo,
  UserProviderListItem,
  UserProviderQuotaResponse,
  UserProduct,
  ProviderTag,
  UserCodeBalanceItem,
  UserUsageLogsResponse,
  UserUsageLogDetailResponse,
  UserStatsFiltersResponse,
  ModelUptimeResponse,
  ModelUptimeDetailResponse,
  RequestOptions,
  StreamHandle,
  StreamOptions,
  OpenAIResponsesRequest,
  QueryValue,
} from './types.js';

type JsonObject = Record<string, unknown>;

function mergePathParams(options: CallOptions | undefined, extra: Record<string, string | number>): CallOptions {
  return { ...options, pathParams: { ...(options?.pathParams || {}), ...extra } };
}

function streamOptions(options: StreamOptions | undefined): Pick<RequestOptions, 'signal' | 'timeoutMs' | 'streamIdleTimeoutMs'> {
  return {
    signal: options?.signal,
    timeoutMs: options?.timeoutMs,
    streamIdleTimeoutMs: options?.idleTimeoutMs,
  };
}

export interface ApiKeyCreateInput extends JsonObject {
  name?: string;
  expiresIn?: number;
  customModelName?: string;
  permissions?: string[];
}

export class CrewRouter {
  readonly http: HttpClient;

  constructor(options: CrewRouterOptions = {}) {
    this.http = new HttpClient(options);
  }

  /** Raw HTTP escape hatch; no operation metadata required. */
  request<T = unknown>(options: RequestOptions): Promise<CrewRouterResponse<T>> {
    return this.http.request<T>(options);
  }

  /** Low-level alias kept for parity with other SDKs. */
  raw<T = unknown>(options: RequestOptions): Promise<CrewRouterResponse<T>> {
    return this.http.request<T>(options);
  }

  /** The generated operation catalog. */
  get operations(): Record<string, CrewRouterOperation> {
    return OPERATIONS;
  }

  operation(id: OperationId | string): CrewRouterOperation {
    const operation = OPERATIONS[id];
    if (!operation) throw new CrewRouterError(`Unknown operation: ${id}`);
    return operation;
  }

  /**
   * Call any generated operation by id.
   *
   * Session-only operations are present in the catalog for documentation but
   * cannot be called with an API Key; they throw before making a request.
   */
  async call<T = unknown>(id: OperationId | string, options: CallOptions = {}): Promise<CrewRouterResponse<T>> {
    const operation = this.operation(id);
    if (operation.sdkStatus === 'excluded' && operation.exclusion === 'session_only') {
      throw new CrewRouterError(
        `Operation "${id}" is session-only and cannot be called with an API Key. Use the browser console or a session client.`,
        { status: 403, code: 'session_required' },
      );
    }
    if (operation.sdkStatus === 'excluded' && operation.exclusion === 'alias') {
      throw new CrewRouterError(`Operation "${id}" is an alias; use its canonical operation instead.`);
    }

    const path = operation.path.replace(/:([A-Za-z0-9_]+)|\*/g, (match, name: string | undefined) => {
      if (!name) {
        const wildcard = options.pathParams?.wildcard ?? options.pathParams?.path;
        if (wildcard === undefined || wildcard === null) {
          throw new CrewRouterError(`Missing path parameter "wildcard" for operation "${id}"`);
        }
        return String(wildcard).split('/').map((segment) => segment.split(':').map(encodeURIComponent).join(':')).join('/');
      }
      const value = options.pathParams?.[name];
      if (value === undefined || value === null) {
        throw new CrewRouterError(`Missing path parameter "${name}" for operation "${id}"`);
      }
      return encodeURIComponent(String(value));
    });

    return this.http.request<T>({
      method: operation.method,
      path,
      query: options.query,
      body: options.body,
      headers: options.headers,
      signal: options.signal,
      responseType: options.responseType,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
      retryNonIdempotent: options.retryNonIdempotent,
    });
  }

  // ---------------------------------------------------------------------------
  // Gateway (OpenAI / Anthropic / Responses)
  // ---------------------------------------------------------------------------

  readonly gateway = {
    chat: {
      completions: {
        create: <T = unknown>(body: ChatCompletionRequest, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
          this.call<T>('gateway.chat.completions.create', { ...options, body }),
        stream: (body: ChatCompletionRequest, options?: StreamOptions): StreamHandle =>
          this.http.stream({ method: 'POST', path: '/v1/chat/completions', body, ...streamOptions(options) }),
      },
    },
    messages: {
      create: <T = unknown>(body: AnthropicMessagesRequest, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('gateway.messages.create', { ...options, body }),
      stream: (body: AnthropicMessagesRequest, options?: StreamOptions): StreamHandle =>
        this.http.stream({ method: 'POST', path: '/v1/messages', body, ...streamOptions(options) }),
    },
    responses: {
      create: <T = unknown>(body: OpenAIResponsesRequest, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('gateway.responses.create', { ...options, body }),
      stream: (body: OpenAIResponsesRequest, options?: StreamOptions): StreamHandle =>
        this.http.stream({ method: 'POST', path: '/v1/responses', body, ...streamOptions(options) }),
    },
    models: {
      list: <T = unknown>(options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('gateway.models.list', options),
    },
    gemini: {
      models: {
        list: <T = unknown>(options?: CallOptions): Promise<CrewRouterResponse<T>> =>
          this.call<T>('v1beta.models.list', options),
        get: <T = unknown>(model: string, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
          this.call<T>('v1beta.models.list2', mergePathParams(options, { wildcard: `${model}` })),
        getV1: <T = unknown>(model: string, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
          this.call<T>('models.list', mergePathParams(options, { wildcard: `${model}` })),
        generateContent: <T = unknown>(model: string, body: JsonObject, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
          this.call<T>('v1beta.models.create', mergePathParams({ ...options, body }, { wildcard: `${model}:generateContent` })),
        streamGenerateContent: (model: string, body: JsonObject, options?: StreamOptions): StreamHandle =>
          this.http.stream({ method: 'POST', path: `/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent`, body, ...streamOptions(options) }),
        streamGenerateContentV1: (model: string, body: JsonObject, options?: StreamOptions): StreamHandle =>
          this.http.stream({ method: 'POST', path: `/v1/models/${encodeURIComponent(model)}:streamGenerateContent`, body, ...streamOptions(options) }),
        countTokens: <T = unknown>(model: string, body: JsonObject, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
          this.call<T>('v1beta.models.create', mergePathParams({ ...options, body }, { wildcard: `${model}:countTokens` })),
        generateContentV1: <T = unknown>(model: string, body: JsonObject, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
          this.call<T>('models.create', mergePathParams({ ...options, body }, { wildcard: `${model}:generateContent` })),
        countTokensV1: <T = unknown>(model: string, body: JsonObject, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
          this.call<T>('models.create', mergePathParams({ ...options, body }, { wildcard: `${model}:countTokens` })),
      },
    },
    interactions: {
      create: <T = unknown>(body: JsonObject, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('interactions.create', { ...options, body }),
      get: <T = unknown>(id: string, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('interactions.byId.get', mergePathParams(options, { id })),
      cancel: <T = unknown>(id: string, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('interactions.byId.cancel', mergePathParams(options, { id })),
      delete: <T = unknown>(id: string, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('interactions.byId.delete', mergePathParams(options, { id })),
      beta: {
        create: <T = unknown>(body: JsonObject, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
          this.call<T>('v1beta.interactions.create', { ...options, body }),
        get: <T = unknown>(id: string, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
          this.call<T>('v1beta.interactions.byId.get', mergePathParams(options, { id })),
        cancel: <T = unknown>(id: string, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
          this.call<T>('v1beta.interactions.byId.cancel', mergePathParams(options, { id })),
        delete: <T = unknown>(id: string, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
          this.call<T>('v1beta.interactions.byId.delete', mergePathParams(options, { id })),
      },
    },
  };

  // ---------------------------------------------------------------------------
  // Core management convenience wrappers. Everything else is reachable through
  // call(operationId, ...) using the generated catalog.
  // ---------------------------------------------------------------------------

  readonly keys = {
    list: <T = ApiKeyListItem[]>(options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.apiKeys.list', options),
    create: <T = unknown>(body: ApiKeyCreateInput, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.apiKeys.create', { ...options, body }),
    update: <T = unknown>(id: string | number, body: JsonObject, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.apiKeys.byId.update', mergePathParams({ ...options, body }, { id })),
    delete: <T = unknown>(id: string | number, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.apiKeys.byId.delete', mergePathParams(options, { id })),
    getModels: <T = ApiKeyModelsResponse>(id: string | number, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.apiKeys.byId.models.list', mergePathParams(options, { id })),
    setModels: <T = ApiKeyModelsUpdateResponse>(id: string | number, body: JsonObject, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.apiKeys.byId.models.update', mergePathParams({ ...options, body }, { id })),
    getConfig: <T = ApiKeyClaudeConfig>(id: string | number, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.apiKeys.byId.config.list', mergePathParams(options, { id })),
    getFusionConfig: <T = ApiKeyFusionConfig>(id: string | number, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.apiKeys.byId.fusionConfig.list', mergePathParams(options, { id })),
    setFusionConfig: <T = ApiKeyActionSuccess>(id: string | number, body: ApiKeyFusionConfigPut, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.apiKeys.byId.fusionConfig.update', mergePathParams({ ...options, body }, { id })),
    getUsage: <T = ApiKeyDailyUsageItem[]>(id: string | number, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.apiKeys.byId.usage.list', mergePathParams(options, { id })),
    getHarnessModels: <T = ApiKeyHarnessModelsResponse>(id: string | number, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.apiKeys.byId.harnessModels.list', mergePathParams(options, { id })),
    getRequestModelBindings: <T = ApiKeyRequestModelBindingsResponse>(id: string | number, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.apiKeys.byId.requestModelBindings.list', mergePathParams(options, { id })),
    setRequestModelBindings: <T = ApiKeyRequestModelBindingsUpdateResponse>(id: string | number, body: ApiKeyRequestModelBindingsPut, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.apiKeys.byId.requestModelBindings.update', mergePathParams({ ...options, body }, { id })),
    getMembers: <T = ApiKeyMembersResponse>(id: string | number, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.apiKeys.byId.members.list', mergePathParams(options, { id })),
    getQuotaWarning: <T = ApiKeyQuotaWarning>(id: string | number, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.apiKeys.byId.quotaWarning.list', mergePathParams(options, { id })),
    setQuotaWarning: <T = ApiKeyQuotaWarning>(id: string | number, body: ApiKeyQuotaWarning, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.apiKeys.byId.quotaWarning.update', mergePathParams({ ...options, body }, { id })),
    getSchedule: <T = ApiKeySchedule>(id: string | number, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.apiKeys.byId.schedule.list', mergePathParams(options, { id })),
    setTags: <T = ApiKeyTagsResponse>(id: string | number, body: { tagIds: Array<number | string> }, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.apiKeys.byId.tags.update', mergePathParams({ ...options, body }, { id })),
    setEnabled: <T = ApiKeyEnabledUpdateResponse>(id: string | number, enabled: boolean, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.apiKeys.byId.enabled.update', mergePathParams({ ...options, body: { enabled } }, { id })),
    setSwallowImages: <T = ApiKeySwallowImagesUpdateResponse>(id: string | number, swallow_images: boolean, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.apiKeys.byId.swallowImages.update', mergePathParams({ ...options, body: { swallow_images } }, { id })),
    setCrewRouterCommands: <T = ApiKeyCommandsUpdateResponse>(id: string | number, crewrouter_commands: boolean, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.apiKeys.byId.crewrouterCommands.update', mergePathParams({ ...options, body: { crewrouter_commands } }, { id })),
  };

  readonly usage = {
    get: <T = DailyUsageItem[]>(query?: Record<string, string | number | boolean | null | undefined | Array<string | number | boolean>>, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.usage.list', { ...options, query }),
    logs: <T = UserUsageLogsResponse>(query?: Record<string, string | number | boolean | null | undefined | Array<string | number | boolean>>, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.usageLogs.list', { ...options, query }),
    getLog: <T = UserUsageLogDetailResponse>(id: string | number, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.usageLogs.byId.get', mergePathParams(options, { id })),
  };

  readonly balance = {
    get: <T = UserBalance>(options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.balance.list', options),
  };

  readonly models = {
    list: <T = UserModelListItem[]>(options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.models.list', options),
    getInfo: <T = UserModelInfo>(id: string, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.models.byId.info.list', mergePathParams(options, { id })),
  };

  readonly currentModel = {
    get: <T = CurrentModelResponse>(options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.currentModel.list', options),
    set: <T = unknown>(body: JsonObject, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.currentModel.update', { ...options, body }),
  };

  readonly modelUptime = {
    get: <T = ModelUptimeResponse>(query?: Record<string, QueryValue>, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.models.uptime.list', { ...options, query }),
    getDetail: <T = ModelUptimeDetailResponse>(id: string, query?: Record<string, QueryValue>, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.models.byId.uptime.list', { ...options, pathParams: { ...(options?.pathParams || {}), id }, query }),
  };

  readonly stats = {
    filters: <T = UserStatsFiltersResponse>(options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.stats.filters.list', options),
  };

  readonly providers = {
    list: <T = UserProviderListItem[]>(options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.providers.list', options),
    getQuota: <T = UserProviderQuotaResponse>(options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.providers.quota.list', options),
  };

  readonly products = {
    list: <T = UserProduct[]>(options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.products.list', options),
  };

  readonly codeBalances = {
    list: <T = UserCodeBalanceItem[]>(options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.codeBalances.list', options),
  };

  readonly providerTags = {
    list: <T = ProviderTag[]>(options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.providerTags.list', options),
  };

  readonly keyTags = {
    list: <T = UserKeyTag[]>(options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.keyTags.list', options),
    create: <T = UserKeyTag>(body: JsonObject, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.keyTags.create', { ...options, body }),
    update: <T = UserKeyTag>(id: string | number, body: JsonObject, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
      this.call<T>('user.keyTags.byId.update', mergePathParams({ ...options, body }, { id })),
  };

  readonly admin = {
    cache: {
      getStatus: <T = CacheStatusResponse>(options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('cache.status.list', options),
      reset: <T = CacheResetResponse>(body: JsonObject = {}, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('cache.reset', { ...options, body }),
    },
    users: {
      list: <T = AdminUsersResponse>(options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('admin.users.list', options),
      getCodeBalances: <T = AdminUserCodeBalanceItem[]>(id: string | number, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('admin.users.byId.codeBalances.list', mergePathParams(options, { id })),
    },
    usageLogs: {
      list: <T = AdminUsageLogsResponse>(query?: Record<string, QueryValue>, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('admin.usageLogs.list', { ...options, query }),
    },
    stats: {
      filters: <T = AdminStatsFiltersResponse>(options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('admin.stats.multi.filters.list', options),
    },
    retention: {
      getConfig: <T = AdminRetentionConfig>(options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('admin.retentionConfig.list', options),
      updateConfig: <T = AdminRetentionConfigUpdateResponse>(body: AdminRetentionConfigUpdate, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('admin.retentionConfig.update', { ...options, body }),
    },
    models: {
      list: <T = unknown>(options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('admin.models.list', options),
      getUptime: <T = ModelUptimeResponse>(query?: Record<string, QueryValue>, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('admin.models.uptime.list', { ...options, query }),
      getUptimeDetail: <T = ModelUptimeDetailResponse>(id: string, query?: Record<string, QueryValue>, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('admin.models.byId.uptime.list', { ...options, pathParams: { ...(options?.pathParams || {}), id }, query }),
    },
    providers: {
      list: <T = unknown>(options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('admin.providers.list', options),
      get: <T = unknown>(id: string | number, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('admin.providers.byId.get', mergePathParams(options, { id })),
      refreshKey: <T = unknown>(id: string | number, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('admin.providers.byId.refreshKey', mergePathParams(options, { id })),
    },
    teams: {
      list: <T = unknown>(options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('admin.teams.list', options),
      getMembers: <T = TeamMember[]>(id: string | number, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('admin.teams.byId.members.list', mergePathParams(options, { id })),
      getModels: <T = TeamModelListItem[]>(id: string | number, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('admin.teams.byId.models.list', mergePathParams(options, { id })),
      getRules: <T = TeamQuotaRule[]>(id: string | number, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('admin.teams.byId.rules.list', mergePathParams(options, { id })),
      createRule: <T = TeamQuotaRuleCreated>(id: string | number, body: TeamQuotaRuleCreateRequest, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('admin.teams.byId.rules.create', mergePathParams({ ...options, body }, { id })),
      deleteRule: <T = TeamRuleDeleteResponse>(id: string | number, ruleId: string, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('admin.teams.byId.rules.byRuleId.delete', mergePathParams(options, { id, ruleId })),
    },
    products: {
      list: <T = AdminProduct[]>(options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('admin.products.list', options),
      create: <T = AdminProduct>(body: AdminProductCreateRequest, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('admin.products.create', { ...options, body }),
      update: <T = AdminProduct>(id: string | number, body: AdminProductUpdateRequest, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('admin.products.byId.update', mergePathParams({ ...options, body }, { id })),
      delete: <T = ApiKeyActionSuccess>(id: string | number, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('admin.products.byId.delete', mergePathParams(options, { id })),
    },
    seriesIcons: {
      list: <T = AdminSeriesIcon[]>(options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('admin.seriesIcons.list', options),
      create: <T = AdminSeriesIconCreateResponse>(body: { name: string; icon_url: string }, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('admin.seriesIcons.create', { ...options, body }),
    },
    providerTags: {
      list: <T = AdminProviderTag[]>(options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('admin.providerTags.list', options),
      create: <T = AdminProviderTagUpdateResponse>(body: JsonObject, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('admin.providerTags.create', { ...options, body }),
      update: <T = AdminProviderTagUpdateResponse>(id: string | number, body: JsonObject, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('admin.providerTags.byId.update', mergePathParams({ ...options, body }, { id })),
      delete: <T = ApiKeyActionSuccess>(id: string | number, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('admin.providerTags.byId.delete', mergePathParams(options, { id })),
      reorder: <T = ApiKeyActionSuccess>(body: { orderedIds: Array<number | string> }, options?: CallOptions): Promise<CrewRouterResponse<T>> =>
        this.call<T>('admin.providerTags.reorder', { ...options, body }),
    },
  };
}
