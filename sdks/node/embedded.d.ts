export interface EmbeddedToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface EmbeddedMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCalls?: EmbeddedToolCall[];
  toolCallId?: string;
}

export interface EmbeddedToolDefinition {
  name: string;
  description?: string;
  inputSchema: { type: "object"; [key: string]: unknown };
}

export interface EmbeddedTool extends EmbeddedToolDefinition {
  validate(input: Record<string, unknown>): boolean;
  authorize?(input: Record<string, unknown>, context: { signal: AbortSignal }): boolean | Promise<boolean>;
  execute(input: Record<string, unknown>, context: { signal: AbortSignal }): string | Promise<string>;
}

export interface EmbeddedOptions {
  mode: "embedded";
  model: string;
  systemPrompt?: string;
  tools?: readonly EmbeddedTool[];
  maxTurns?: number;
  timeoutMs?: number;
  provider(request: {
    model: string;
    messages: EmbeddedMessage[];
    tools: EmbeddedToolDefinition[];
    signal: AbortSignal;
  }): { text?: string; toolCalls?: EmbeddedToolCall[] } | Promise<{ text?: string; toolCalls?: EmbeddedToolCall[] }>;
}

export interface EmbeddedSessionSummary {
  id: string;
  title: string | null;
  status: "idle" | "running";
  last_sequence: number;
}

export interface EmbeddedRunStatus {
  session_id: string;
  request_id: string;
  run_id: string;
  status: "running" | "succeeded" | "failed" | "cancelled";
  finalText?: string;
  error?: string;
}

export interface EmbeddedRun {
  readonly requestId: string;
  status(): Promise<EmbeddedRunStatus>;
  wait(): Promise<EmbeddedRunStatus>;
  cancel(): Promise<void>;
}

export interface EmbeddedSession {
  readonly id: string;
  snapshot(): Promise<EmbeddedSessionSummary & { transcript: EmbeddedMessage[] }>;
  run(prompt: string, options?: { requestId?: string }): Promise<EmbeddedRun>;
  runByRequestId(requestId: string): EmbeddedRun;
  cancelActiveRun(): Promise<void>;
  events(options?: { after?: number; signal?: AbortSignal }): AsyncIterableIterator<{
    sequence: number;
    run_id: string;
    type: string;
    payload: unknown;
  }>;
}

export class EmbeddedError extends Error {}

export class EmbeddedAgent {
  private constructor();
  static start(options: EmbeddedOptions): Promise<EmbeddedAgent>;
  readonly capabilities: readonly string[];
  listSessions(): Promise<EmbeddedSessionSummary[]>;
  createSession(options?: { title?: string }): Promise<EmbeddedSession>;
  openSession(id: string): Promise<EmbeddedSession>;
  close(): Promise<void>;
}
