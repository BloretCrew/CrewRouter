export type PluginTaskStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface PluginTaskRecord<Result extends Record<string, unknown> = Record<string, unknown>> {
  id: number;
  task_name: string;
  status: PluginTaskStatus;
  attempts: number;
  max_attempts: number;
  available_at: string;
  result?: Result | null;
  last_error?: string | null;
}

export interface PluginEvent<T extends Record<string, unknown> = Record<string, unknown>> {
  schemaVersion: 1;
  event:
    | 'plugin.lifecycle.v1' | 'model.health.changed.v1' | 'quota.threshold.v1'
    | 'gateway.request.completed.v1' | 'gateway.request.failed.v1' | 'usage.recorded.v1'
    | 'apikey.created.v1' | 'apikey.updated.v1' | 'apikey.revoked.v1' | 'apikey.deleted.v1' | 'apikey.rotated.v1'
    | 'provider.health.changed.v1' | 'quota.updated.v1' | 'policy.hit.v1' | 'balance.low.v1' | 'task.failed.v1';
  occurredAt: string;
  payload: Readonly<T>;
}

export interface PluginQuotaConfigField {
  key: string;
  type: 'string' | 'number' | 'integer' | 'boolean' | 'secret' | 'textarea' | 'json' | 'array';
  label?: string;
  description?: string;
  required?: boolean;
  default?: unknown;
  options?: Array<{ value: string; label?: string } | string>;
  min?: number;
  max?: number;
  secret?: boolean;
}

export interface PluginQuotaModeDefinition {
  mode: string;
  label?: string;
  description?: string;
  perKey?: boolean;
  configFields?: PluginQuotaConfigField[];
  defaultThreshold?: number | { remaining?: number; percent?: number };
  scheduleInterval?: number;
  normalize?(raw: Record<string, any>): { remaining?: number; windows?: Array<Record<string, any>>; error?: string };
  fetch(provider: Record<string, any>, options: { signal?: AbortSignal }): Record<string, any> | Promise<Record<string, any>>;
}

export interface PluginAuthHeaders {
  [header: string]: string;
}

export interface PluginProviderFormatDefinition {
  name: string;
  label?: string;
  description?: string;
  buildUrl(provider: Record<string, any>, model?: string, options?: { stream?: boolean; [key: string]: any }): string;
  authHeaders?(provider: Record<string, any>): PluginAuthHeaders;
  encodeRequest(ir: Record<string, any>, options?: { stream?: boolean; provider?: Record<string, any> }): Record<string, any>;
  decodeResponse(body: any, options?: { provider?: Record<string, any> | null }): Record<string, any>;
  decodeStreamEvent?(event: Record<string, any>, options?: { mergeUsage?: (event: Record<string, any>) => Record<string, any> }): Record<string, any>;
  isTerminal?(event: Record<string, any>): boolean;
  buildTestUrl?(provider: Record<string, any>, model?: string): string;
  buildTestBody?(model?: string, options?: { provider?: Record<string, any> }): Record<string, any>;
  parseTestResponse?(body: any, options?: Record<string, any>): Record<string, any>;
}

export interface PluginKeyModeDefinition {
  name: string;
  label?: string;
  description?: string;
  fetch(provider: Record<string, any>, options: { signal?: AbortSignal }): string | { key: string; expiresIn?: number } | Promise<string | { key: string; expiresIn?: number }>;
}

export interface PluginModelSourceDefinition {
  name: string;
  label?: string;
  description?: string;
  fetch(provider: Record<string, any>, options: { apiKey?: string; signal?: AbortSignal }): { models: Array<{ id: string; name?: string; [key: string]: any }> } | Promise<{ models: Array<{ id: string; name?: string; [key: string]: any }> }>;
}

export interface PluginBillingRateParserDefinition {
  name: string;
  label?: string;
  description?: string;
  parse(provider: Record<string, any>, options: { signal?: AbortSignal }): { quotes: Array<Record<string, any>> } | Promise<{ quotes: Array<Record<string, any>> }>;
}

export interface PluginProxyResolverDefinition {
  name: string;
  label?: string;
  description?: string;
  resolve(provider: Record<string, any>, options: { signal?: AbortSignal }): string | string[] | Array<Record<string, any>> | Promise<string | string[] | Array<Record<string, any>>>;
}

export interface PluginCredentialImporterDefinition {
  name: string;
  label?: string;
  description?: string;
  parse(input: unknown): Record<string, any> | Promise<Record<string, any>>;
}

export interface PluginHealthCheckDefinition {
  name: string;
  label?: string;
  check(provider: Record<string, any>, options: { signal?: AbortSignal; pingUrl?: Function; provider?: Record<string, any> }): { ok: boolean; latency_ms?: number; status_code?: number; note?: string; error?: string } | Promise<{ ok: boolean; latency_ms?: number; status_code?: number; note?: string; error?: string }>;
}

export interface PluginKeyCheckDefinition {
  name: string;
  label?: string;
  check(provider: Record<string, any>, options: { apiKey?: string; signal?: AbortSignal }): { ok: boolean; error?: string; balance?: unknown } | Promise<{ ok: boolean; error?: string; balance?: unknown }>;
}

export interface PluginModelNormalizerDefinition {
  name: string;
  label?: string;
  normalize(model: Record<string, any>, options: { provider?: Record<string, any> }): Record<string, any> | Promise<Record<string, any>>;
}

export interface PluginErrorClassifierDefinition {
  name: string;
  label?: string;
  classify(input: { status?: number; code?: string; format?: string; timeout?: boolean; provider?: Record<string, any> | null }): { category: string; retryable?: boolean; type?: string; status?: number };
}

export interface PluginRetryPolicyDefinition {
  name: string;
  label?: string;
  decide(error: Record<string, any>, options: { context?: Record<string, any>; status?: number; code?: string }): boolean | { retry: boolean };
}

export interface PluginPriceOverrideDefinition {
  name: string;
  label?: string;
  apply(quote: Record<string, any>, options: { provider?: Record<string, any>; model?: Record<string, any> }): Record<string, any> | Promise<Record<string, any>>;
}

export interface PluginCredentialExporterDefinition {
  name: string;
  label?: string;
  export(provider: Record<string, any>, options: { includeSecrets?: boolean }): Record<string, any> | Promise<Record<string, any>>;
}

export interface PluginToolDefinition {
  name: string;
  description: string;
  inputSchema?: Record<string, any>;
  write?: boolean;
  adminOnly?: boolean;
  requiredScope?: string;
  handler(args: Record<string, any>, context: Record<string, any>): Record<string, any> | Promise<Record<string, any>>;
}

export interface PluginDocumentExtractorDefinition {
  name: string;
  label?: string;
  extensions?: string[];
  mimeTypes?: string[];
  extract(buffer: Buffer, options: { fileName?: string; mimeType?: string }): string | Promise<string> | { text: string; [key: string]: unknown } | Promise<{ text: string; [key: string]: unknown }>;
}

export interface PluginInstructionParserDefinition {
  name: string;
  label?: string;
  patterns: string[];
  flags?: string;
}

export interface PluginCommandDefinition {
  id: string;
  aliases?: string[];
  description?: string;
  run(args: string): string | Promise<string>;
}

export interface PluginNotificationChannelDefinition {
  name: string;
  label?: string;
  send(payload: { userId: number; type: string; title?: string; body: string; metadata?: Record<string, any> }): void | Promise<void>;
}

export interface PluginMaskingRuleDefinition {
  name: string;
  kind: string;
  prefix?: string;
  regex?: string;
  flags?: string;
  check?: (value: string) => boolean;
}

export interface PluginContext {
  readonly pluginId: string;
  readonly version: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly log: {
    info(...values: unknown[]): void;
    warn(...values: unknown[]): void;
    error(...values: unknown[]): void;
  };
  on(name: string, handler: (payload: Record<string, unknown>, meta: Readonly<Record<string, unknown>>) => unknown | Promise<unknown>, priority?: number): void;
  tasks?: {
    register(name: string, handler: (payload: Record<string, unknown>, meta: { taskId: number; attempt: number; signal: AbortSignal }) => Record<string, unknown> | null | Promise<Record<string, unknown> | null>): void;
    enqueue(name: string, payload: Record<string, unknown>, options: { idempotencyKey: string; maxAttempts?: number }): Promise<PluginTaskRecord>;
    get(taskId: number | string): Promise<PluginTaskRecord | null>;
    cancel(taskId: number | string): Promise<{ id: number; status: 'cancelled' } | null>;
  };
  events?: {
    on(event: PluginEvent['event'], handler: (event: PluginEvent) => void | Promise<void>): void;
  };
  expose?(method: string, path: string, handler: (req: Record<string, any>, res: Record<string, any>) => void | Promise<void>): void;
  registerQuotaMode?(definition: PluginQuotaModeDefinition): { mode: string; label: string; description: string; perKey: boolean };
  registerProviderFormat?(format: string, definitionOrClass: PluginProviderFormatDefinition | Function): { name: string; value: string; label: string; description: string };
  registerTransform?(sourceFormat: string, targetFormat: string, transform: { request: Function; response: Function }): void;
  registerKeyMode?(definition: PluginKeyModeDefinition): { name: string; value: string; label: string; description: string };
  registerModelSource?(definition: PluginModelSourceDefinition): { name: string; value: string; label: string; description: string };
  registerBillingRateParser?(definition: PluginBillingRateParserDefinition): { name: string; value: string; label: string; description: string };
  registerProxyResolver?(definition: PluginProxyResolverDefinition): { name: string; value: string; label: string; description: string };
  registerCredentialImporter?(definition: PluginCredentialImporterDefinition): { name: string; value: string; label: string; description: string };
  registerHealthCheck?(definition: PluginHealthCheckDefinition): { name: string; value: string; label: string; description: string };
  registerKeyCheck?(definition: PluginKeyCheckDefinition): { name: string; value: string; label: string; description: string };
  registerModelNormalizer?(definition: PluginModelNormalizerDefinition): { name: string; value: string; label: string; description: string };
  registerErrorClassifier?(definition: PluginErrorClassifierDefinition): { name: string; value: string; label: string; description: string };
  registerRetryPolicy?(definition: PluginRetryPolicyDefinition): { name: string; value: string; label: string; description: string };
  registerPriceOverride?(definition: PluginPriceOverrideDefinition): { name: string; value: string; label: string; description: string };
  registerCredentialExporter?(definition: PluginCredentialExporterDefinition): { name: string; value: string; label: string; description: string };
  onLifecycle?(action: 'install' | 'enable' | 'disable' | 'upgrade' | 'uninstall', handler: (event: { action: string; pluginId: string; version?: string; fromVersion?: string }) => void | Promise<void>): void;
  usage?: {
    summary(req: Record<string, any>, opts?: Record<string, any>): Promise<Record<string, any>>;
    models(req: Record<string, any>, opts?: Record<string, any>): Promise<Record<string, any>>;
    providers(req: Record<string, any>, opts?: Record<string, any>): Promise<Record<string, any>>;
    requestTypes(req: Record<string, any>, opts?: Record<string, any>): Promise<Record<string, any>>;
    apiKeys(req: Record<string, any>, opts?: Record<string, any>): Promise<Record<string, any>>;
  };
  exportUsage?: {
    json(req: Record<string, any>, opts?: Record<string, any>): Promise<Record<string, any>>;
    csv(req: Record<string, any>, opts?: Record<string, any>): Promise<string>;
    ndjson(req: Record<string, any>, opts?: Record<string, any>): Promise<string>;
  };
  preferences?: {
    get(req: Record<string, any>): Promise<Record<string, any>>;
    granted(req: Record<string, any>): Promise<boolean>;
    set(req: Record<string, any>, patch: Record<string, any>): Promise<Record<string, any>>;
  };
  adminView?: {
    plugins(): Promise<Array<Record<string, any>>>;
    providers(): Promise<Array<Record<string, any>>>;
    pluginStats(): Promise<Record<string, any>>;
  };
  registerTool?(definition: PluginToolDefinition): Record<string, any>;
  registerDocumentExtractor?(definition: PluginDocumentExtractorDefinition): Record<string, any>;
  registerInstructionParser?(definition: PluginInstructionParserDefinition): Record<string, any>;
  registerCommand?(definition: PluginCommandDefinition): Record<string, any>;
  registerNotificationChannel?(definition: PluginNotificationChannelDefinition): Record<string, any>;
  notify?(userId: number, type: string, body: string, metadata?: Record<string, any>): Promise<unknown>;
  registerMaskingRule?(definition: PluginMaskingRuleDefinition): Record<string, any>;
}

export type PluginFactory = (ctx: PluginContext) => void | Promise<void>;
