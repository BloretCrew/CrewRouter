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
  event: 'plugin.lifecycle.v1' | 'model.health.changed.v1' | 'quota.threshold.v1';
  occurredAt: string;
  payload: Readonly<T>;
}

export interface PluginQuotaModeDefinition {
  mode: string;
  label?: string;
  description?: string;
  perKey?: boolean;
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
}

export type PluginFactory = (ctx: PluginContext) => void | Promise<void>;
